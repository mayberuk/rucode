import { useAtomValue } from "@effect/atom-react";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type LimitPace,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  collectProviderUsageLimits,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";
import { msg, part, plural, useGT, useMessages, useLocale } from "gt-react";
import { ChevronDownIcon, TrendingUpIcon } from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject, useId, type JSX } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp, formatAccountTime } from "../../timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { AccountChip, accountInitials } from "../usage/UsageLimitsPooled";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_CHEVRON_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
  threadDetailsAccount,
  usageEstimateSplit,
  type UsageEstimateSegment,
  type UsageWindowSplit,
} from "./ThreadDetailsUsage.logic";
import type { UsageSummary } from "@t3tools/contracts/usage";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { environmentPoolBook } from "@t3tools/client-runtime/state/accountPools";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { signInsOutsideScope, startedThreadPool } from "@t3tools/shared/accountPools";
import { makeWindow } from "@t3tools/shared/usageFormat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as DateTime from "effect/DateTime";
import { draftLaunchAccount, useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { accountPools } from "../../state/accountPools";
import { accountPoolCopy } from "../../state/accountPoolCopy";
import { useAccountFleet } from "../../state/accounts";
import { useAccountFleetWithReadings } from "../../state/accountSwitching";
import { useQuietThreadShell } from "../../state/entities";
import { useThreadInitiative } from "../../pluginCards/live/liveAtoms";
import { useEnvironment } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { accountDisplayLabel, fleetAccount } from "../settings/addAccountDialog.logic";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { PaceIcon } from "../usage/UsageLimits";
import { AccountSummary } from "./ComposerUsageLimits";
import { usageMeterModel, type UsageMeterWindow } from "./usageMeter.logic";

const LegacyCollapsedLimitGroups = Schema.Array(Schema.String);
const isLegacyCollapsed = Schema.is(LegacyCollapsedLimitGroups);
const CollapsedLimitGroups = Schema.Union([
  LegacyCollapsedLimitGroups,
  Schema.Record(Schema.String, Schema.Boolean),
]);

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

// Segments shade the same colour the unsplit fill would use, so a stale, warning or error window
// still reads as one.
const SEGMENT_COLOR = {
  neutral: {
    thisInitiative: "bg-foreground",
    otherInitiatives: "bg-foreground/60",
    everythingElse: "bg-foreground/40",
  },
  stale: {
    thisInitiative: "bg-muted-foreground",
    otherInitiatives: "bg-muted-foreground/60",
    everythingElse: "bg-muted-foreground/40",
  },
  warning: {
    thisInitiative: "bg-warning",
    otherInitiatives: "bg-warning/60",
    everythingElse: "bg-warning/40",
  },
  error: {
    thisInitiative: "bg-error",
    otherInitiatives: "bg-error/60",
    everythingElse: "bg-error/40",
  },
} satisfies Record<string, Record<UsageEstimateSegment["kind"], string>>;

function segmentColors({ tone }: UsageMeterWindow, stale: boolean) {
  return SEGMENT_COLOR[stale ? "stale" : (tone ?? "neutral")];
}

const NO_USAGE_SUMMARY = Atom.make(AsyncResult.initial<UsageSummary>());
const ESTIMATE_FRESHNESS_MS = 15 * 60_000;

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
}

export type UsageTone = "error" | "warning" | null;

function threadUsageAccount(
  { providerInstanceId, model, providers, sources }: Omit<UsageMeterProps, "environmentId">,
  now: number,
) {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const report =
    providerInstanceId === null
      ? null
      : collectProviderUsageLimits(providerInstanceId, providers, sources, now, model);
  // A deduplicated report may omit this instance. Its native snapshot still belongs to this thread.
  const account = report?.accounts.find((entry) => entry.instanceId === providerInstanceId);
  return { provider, account, limits: account?.limits ?? provider?.usageLimits };
}

function UsageMeterTrack({
  row,
  stale,
  showUsed,
  compact = false,
  segments,
}: {
  readonly row: UsageMeterWindow;
  readonly stale: boolean;
  readonly showUsed: boolean;
  readonly compact?: boolean;
  readonly segments?: readonly UsageEstimateSegment[] | undefined;
}) {
  const colors = segmentColors(row, stale);
  const segmentPercent = segments?.reduce((total, segment) => total + segment.percent, 0) ?? 0;
  // Flex factors that sum below one leave part of the used fill empty.
  const segmentDivisor = segmentPercent > 0 && segmentPercent < 1 ? segmentPercent : 1;
  const tick =
    row.elapsedPercent === null
      ? null
      : `clamp(3px, ${usageLimitDisplayPercent(100 - row.elapsedPercent, showUsed)}%, calc(100% - 3px))`;
  const left = `calc(${tick} - 2.5px)`;
  const right = `calc(${tick} + 2.5px)`;
  const gap =
    tick === null
      ? undefined
      : {
          clipPath: `polygon(0 0, ${left} 0, ${left} 100%, ${right} 100%, ${right} 0, 100% 0, 100% 100%, 0 100%)`,
        };

  return (
    <span
      aria-hidden
      dir="ltr"
      className={cn("relative block shrink-0", compact ? "h-[12px] w-[32px]" : "h-[16px] w-full")}
    >
      <span
        className="absolute inset-x-0 top-1/2 h-[4px] -translate-y-1/2 rounded-full bg-muted"
        style={gap}
      >
        <span
          className={cn(
            segments
              ? cn("flex h-full gap-px overflow-hidden rounded-full", !showUsed && "ml-auto")
              : [
                  "block h-full rounded-full transition-[width] duration-150 ease-out motion-reduce:transition-none",
                  stale
                    ? "bg-muted-foreground"
                    : row.tone === "error"
                      ? "bg-error"
                      : row.tone === "warning"
                        ? "bg-warning"
                        : "bg-foreground",
                ],
          )}
          data-testid="usage-meter-fill"
          style={{
            // The split divides what was used, so it covers that end of the bar in either mode.
            width: `${segments ? row.usedPercent : usageLimitDisplayPercent(100 - row.usedPercent, showUsed)}%`,
          }}
        >
          {segments?.map(({ kind, percent }) => (
            <span
              key={kind}
              className={cn(
                "h-full basis-0 first:rounded-s-full last:rounded-e-full",
                colors[kind],
              )}
              style={{ flexGrow: percent / segmentDivisor }}
            />
          ))}
        </span>
      </span>
      {tick === null ? null : (
        <span
          className={cn(
            "absolute w-[1.5px] -translate-x-1/2 rounded-full bg-muted-foreground",
            compact ? "inset-y-px" : "inset-y-[3px]",
          )}
          style={{ left: tick }}
        />
      )}
    </span>
  );
}

function UsageEstimateLegend({
  split,
  colors,
}: {
  readonly split: UsageWindowSplit;
  readonly colors: Record<UsageEstimateSegment["kind"], string>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    trailingZeroDisplay: "stripIfInteger",
  });
  const showDollars = (usd: number) =>
    usd < 0.01 ? gt`<${{ amount: dollars.format(0.01) }}` : dollars.format(usd);
  if (split.segments === null) {
    return (
      <p className="mt-1 flex justify-between gap-2 text-muted-foreground tabular-nums">
        <span>{gt`At API prices`}</span>
        <span className="text-foreground/80">{showDollars(split.pricedUsd)}</span>
      </p>
    );
  }
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const labels = {
    thisInitiative: gt`This initiative`,
    otherInitiatives: gt`Other initiatives`,
    everythingElse: gt`Everything else`,
  };
  return (
    <ul className="mt-1 grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-0.5 tabular-nums">
      {split.segments.map((segment) => (
        <li key={segment.kind} className="col-span-4 grid grid-cols-subgrid items-center">
          <span aria-hidden className={cn("size-2 rounded-xs", colors[segment.kind])} />
          <span className="text-muted-foreground">{labels[segment.kind]}</span>
          <span className="text-end text-foreground/80">
            {gt`≈${{ percent: percent.format(segment.percent / 100) }}`}
          </span>
          <span className="min-w-10 text-end text-muted-foreground">
            {showDollars(segment.usd)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function visibleUsageEstimate(
  result: AsyncResult.AsyncResult<UsageSummary, unknown>,
  instanceId: ProviderInstanceId,
  initiativeSlug: string | null,
  rows: readonly UsageMeterWindow[],
) {
  if (!AsyncResult.isSuccess(result) || result.waiting) return null;
  const splits = usageEstimateSplit(result.value.limitEstimate, instanceId, initiativeSlug);
  if (splits === null) return null;
  for (const { window } of rows) {
    const split = splits.get(window.id);
    if (split !== undefined) {
      const sampledAt = Date.parse(split.lastSampleAt);
      if (Number.isFinite(sampledAt))
        return { splits, lastSampleAt: split.lastSampleAt, sampledAt };
    }
  }
  return null;
}

type UsageMeterProps = Omit<ThreadDetailsUsageInput, "contextWindow"> & {
  readonly environmentId: EnvironmentId;
  readonly providers: readonly ServerProvider[];
};

function useProvidersForCwd(environmentId: EnvironmentId, cwd: string | null) {
  return resolveProvidersForCwd(
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS,
    cwd,
  );
}

export function ThreadDetailsThreadUsageMeter({
  cwd,
  ...props
}: Omit<UsageMeterProps, "providers"> & {
  readonly threadId: ThreadId;
  readonly cwd: string | null;
}) {
  const providers = useProvidersForCwd(props.environmentId, cwd);
  const details = useThreadDetailsAccount({
    environmentId: props.environmentId,
    threadId: props.threadId,
    providerInstanceId: props.providerInstanceId,
    providers,
    model: props.model,
    now: Date.parse(`${useNowMinute()}:00Z`),
  });
  return details?.account === null ? null : (
    <ThreadDetailsUsageMeter {...props} providers={providers} />
  );
}

export function ThreadDetailsUsageMeter({
  threadId,
  ...props
}: UsageMeterProps & { readonly threadId?: ThreadId }): JSX.Element | null {
  return threadId === undefined ? (
    <UsageMeter key={props.environmentId} {...props} initiativeSlug={null} />
  ) : (
    <ThreadUsageMeter key={props.environmentId} {...props} threadId={threadId} />
  );
}

function ThreadUsageMeter({
  threadId,
  ...props
}: UsageMeterProps & { readonly threadId: ThreadId }) {
  const initiative = useThreadInitiative(props.environmentId, threadId);
  return <UsageMeter {...props} initiativeSlug={initiative?.slug ?? null} />;
}

function meterPercentClass({ tone }: UsageMeterWindow, stale: boolean) {
  return cn(
    "font-medium tabular-nums",
    stale
      ? "text-muted-foreground"
      : tone === "error"
        ? "text-error-foreground"
        : tone === "warning" && "text-warning-foreground",
  );
}

function UsageMeter({
  environmentId,
  initiativeSlug,
  ...usage
}: UsageMeterProps & { readonly initiativeSlug: string | null }): JSX.Element | null {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const environment = useEnvironment(environmentId);
  const environmentLabel = environment?.label ?? gt`Unknown environment`;
  const environmentConnected = environment?.connection.phase === "connected";
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [handle] = useState(PopoverCreateHandle);
  const [summaryQuery, setSummaryQuery] = useState<ReturnType<
    typeof serverEnvironment.usageSummary
  > | null>(null);
  const summary = useAtomValue(summaryQuery ?? NO_USAGE_SUMMARY);
  const triggerId = useId();
  const popupRef = useRef<HTMLDivElement>(null);
  const { provider, account, limits } = threadUsageAccount(usage, now);
  const model = usageMeterModel({ limits, environmentConnected, now }, m);
  const estimate =
    model === null || provider === undefined
      ? null
      : visibleUsageEstimate(summary, provider.instanceId, initiativeSlug, model.rows);
  const estimateStale = useDeadlinePassed(
    estimate === null
      ? null
      : estimate.sampledAt - toServerClock(environmentId, 0) + ESTIMATE_FRESHNESS_MS + 1,
  );
  if (model === null || provider === undefined) return null;
  const estimateNote =
    estimate === null
      ? null
      : estimateStale
        ? gt`Last reading ${{
            time: formatUpcomingTimestamp(
              estimate.lastSampleAt,
              timestampFormat,
              now,
              undefined,
              m,
            ),
          }}`
        : initiativeSlug === null
          ? gt`Weekly counts your whole account`
          : gt`Estimated · weekly counts your whole account`;

  const providerName = providerClients.get(provider.driver)?.label ?? String(provider.driver);
  const instanceName =
    account?.displayName?.trim() ||
    provider.displayName?.trim() ||
    (String(provider.instanceId) === String(provider.driver) ? providerName : provider.instanceId);
  const accountName = instanceName.includes("@") ? gt`Hidden account` : instanceName;
  const plan = account?.plan ?? provider.auth.label;
  const accountLabel = plan ? `${accountName} · ${plan}` : accountName;
  const title = gt`${{ provider: providerName }} usage`;
  const unavailable = gt`Usage unavailable`;
  const stale = model.freshness === "stale";
  const staleNotice =
    model.staleReason === "disconnected"
      ? gt`Reconnecting to ${{ environment: environmentLabel }}… Showing the last known usage.`
      : model.staleReason === "window-reset"
        ? gt`This window has reset. Waiting for the next reading.`
        : null;
  const notice =
    model.notice === "No limits reported."
      ? gt`No limits reported.`
      : model.notice === "This account has no subscription limits."
        ? gt`This account has no subscription limits.`
        : model.notice === "Could not read limits."
          ? gt`Could not read limits.`
          : model.notice;
  const paceLabels = {
    ahead: gt`Ahead of pace`,
    on: gt`On pace`,
    under: gt`Under pace`,
  } satisfies Record<LimitPace, string>;
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const rows = model.rows.map((row) => {
    let reset = null;
    let resetHint = null;
    if (row.resetsAt !== null && row.window.resetsAt !== undefined) {
      const untilReset = row.resetsAt - now;
      const time = formatUpcomingTimestamp(row.window.resetsAt, timestampFormat, now, undefined, m);
      const duration = formatDuration(untilReset, m);
      reset = untilReset < 0 ? gt`Reset ${{ time }}` : gt`Resets ${{ time }} · in ${{ duration }}`;
      resetHint =
        untilReset < 0
          ? gt`Reset`
          : untilReset < 24 * 60 * 60_000
            ? duration.split(" ")[0]
            : weekday.format(row.resetsAt);
    }
    const count = Number.parseInt(row.shortLabel, 10);
    const hours = row.shortLabel.endsWith("h");
    const shortLabel =
      row.lengthLabel === null ? row.shortLabel : hours ? gt`${{ count }}h` : gt`${{ count }}d`;
    const length =
      row.lengthLabel === null
        ? null
        : hours
          ? gt`${plural({ count }, { one: part`${{ count }} hour`, other: part`${{ count }} hours` })}`
          : gt`${plural({ count }, { one: part`${{ count }} day`, other: part`${{ count }} days` })}`;
    const label = length === null ? row.window.label : `${row.window.label} · ${length}`;
    const amount = showUsed
      ? gt`${{ used: row.usedPercent }}% used`
      : gt`${{ left: 100 - row.usedPercent }}% left`;
    const pace = row.pace === null ? null : paceLabels[row.pace];
    return { row, shortLabel, label, amount, pace, reset, resetHint };
  });
  const header = rows.filter(({ row }) => model.header.includes(row));
  const accessibleName = [
    title,
    accountLabel,
    notice === null ? staleNotice : unavailable,
    ...header.map(({ label, amount, pace, reset }) =>
      [label, amount, pace ?? gt`Pace unavailable`, reset ?? gt`Reset time unavailable`].join(", "),
    ),
  ]
    .filter(Boolean)
    .join(". ");

  return (
    <div className="flex flex-col items-start px-1.5 pt-0.5 pb-1">
      <Popover
        handle={handle}
        onOpenChange={(open) => {
          if (!open) {
            setSummaryQuery(null);
            return;
          }
          if (!environmentConnected) return;
          void refreshUsageLimits(
            environmentId,
            () => refreshProviders({ environmentId, input: {} }),
            true,
          );
          if (provider.driver === "claudeAgent" && model.rows.length > 0) {
            setSummaryQuery(
              serverEnvironment.usageSummary({
                environmentId,
                input: { ...makeWindow(8, new Date(now)), limitEstimate: true },
              }),
            );
          }
        }}
      >
        <PopoverTrigger
          id={triggerId}
          handle={handle}
          openOnHover
          render={<Button size="xs-multiline" variant="ghost" />}
          aria-label={accessibleName}
          onFocus={(event) => {
            if (
              !handle.isOpen &&
              event.currentTarget.matches(":focus-visible") &&
              !popupRef.current?.contains(event.relatedTarget)
            ) {
              handle.open(triggerId);
            }
          }}
        >
          {header.length === 0 ? (
            <span className="text-muted-foreground">{notice === null ? title : unavailable}</span>
          ) : (
            <span className="flex min-w-0 flex-wrap items-center gap-x-3 tabular-nums">
              {header.map(({ row, shortLabel, amount, resetHint }) => (
                <span
                  key={row.window.id}
                  className="inline-flex items-center gap-1.25 whitespace-nowrap"
                >
                  <span className="max-w-16 truncate text-muted-foreground">{shortLabel}</span>
                  <UsageMeterTrack row={row} stale={stale} showUsed={showUsed} compact />
                  <span className={meterPercentClass(row, stale)}>{amount}</span>
                  {resetHint ? <span className="text-muted-foreground">{resetHint}</span> : null}
                </span>
              ))}
            </span>
          )}
        </PopoverTrigger>
        <PopoverPopup
          ref={popupRef}
          aria-label={title}
          initialFocus={false}
          width="md"
          align="end"
          padding="compact"
        >
          <div className="flex flex-col gap-3 text-xs">
            {staleNotice ? <p className="text-muted-foreground">{staleNotice}</p> : null}
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <span className="font-medium text-foreground">{title}</span>
              <span className="ms-auto min-w-0 text-end break-words text-muted-foreground">
                {environmentLabel} · {account ? <AccountSummary account={account} /> : accountLabel}
              </span>
            </div>
            {notice === null ? (
              <>
                {rows.map(({ row, label, amount, pace, reset }) => {
                  const split = estimate?.splits.get(row.window.id);
                  return (
                    <div
                      key={row.window.id}
                      className={cn(
                        "flex flex-col gap-0.5",
                        estimate && "[&+&]:border-t [&+&]:border-border/60 [&+&]:pt-3",
                      )}
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-muted-foreground">{label}</span>
                        <span className={cn("shrink-0", meterPercentClass(row, stale))}>
                          {amount}
                        </span>
                      </div>
                      <UsageMeterTrack
                        row={row}
                        stale={stale}
                        showUsed={showUsed}
                        segments={split?.segments ?? undefined}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-x-2 text-muted-foreground tabular-nums">
                        {showUsed && !stale && row.tone !== null ? (
                          <span>{gt`${{ left: 100 - row.usedPercent }}% left`}</span>
                        ) : row.pace !== null ? (
                          <span className="inline-flex items-center gap-1.5">
                            <PaceIcon pace={row.pace} />
                            {pace}
                          </span>
                        ) : null}
                        {reset ? <span className="ms-auto">{reset}</span> : null}
                      </div>
                      {split ? (
                        <UsageEstimateLegend split={split} colors={segmentColors(row, stale)} />
                      ) : null}
                    </div>
                  );
                })}
                <p className="text-muted-foreground">
                  {gt`The line is where even spending would be.`}
                </p>
                {estimateNote ? (
                  <p className="-mt-2 text-muted-foreground">{estimateNote}</p>
                ) : null}
              </>
            ) : (
              <p className="text-muted-foreground">{notice}</p>
            )}
          </div>
        </PopoverPopup>
      </Popover>
    </div>
  );
}

function limitTone(left: number, ahead: boolean): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20 || ahead) return "warning";
  return null;
}

function openUsageLimits() {
  saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "accounts" });
}

/** The thread's account and pool; null before pools and for a provider without them. */
function useThreadDetailsAccount({
  environmentId,
  threadId,
  providerInstanceId,
  providers,
  model,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | undefined;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providers: readonly ServerProvider[];
  readonly model: string | null;
  readonly now: number;
}) {
  const m = useMessages();
  const book = useAtomValue(accountPools.fleetAtom, (sync) =>
    environmentPoolBook(sync, environmentId),
  );
  const thread = useQuietThreadShell(threadId === undefined ? null : { environmentId, threadId });
  const machine = useEnvironment(environmentId);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { fleet, readings } = useAccountFleetWithReadings();
  if (book === null || thread === null) return null;
  const instanceId = providerInstanceId ?? thread.modelSelection.instanceId;
  const signIns = fleet.accounts.flatMap((account) =>
    account.signIns.filter((signIn) => signIn.environmentId === environmentId),
  );
  const instance = book.instances.find(
    (row) => row.environmentId === environmentId && row.instanceId === instanceId,
  );
  const loginId = instance?.sharesLoginOf ?? instanceId;
  const accountKey =
    book.instances.find((row) => row.environmentId === environmentId && row.instanceId === loginId)
      ?.accountKey ??
    signIns.find((row) => row.instanceId === loginId)?.accountKey ??
    null;
  const account = book.accounts.find((row) => row.key === accountKey && !row.existence.removed);
  const provider =
    account?.provider ??
    providers.find((row) => row.instanceId === instanceId)?.driver ??
    book.pools.find((row) => row.id === thread.accountPool?.poolId)?.provider;
  if (provider !== "claudeAgent" && provider !== "codex") return null;
  const accountPool = startedThreadPool(book, thread, accountKey);
  if (accountPool === undefined) return null;
  const scope = fleet.machines.find((row) => row.environmentId === environmentId)?.machineScope;
  const turnedOff = signInsOutsideScope(book, scope ?? "any", signIns);
  for (const row of providers) if (!row.enabled) turnedOff.add(row.instanceId);

  return threadDetailsAccount(
    {
      book,
      model,
      environmentId,
      provider: provider === "claudeAgent" ? "claudeAgent" : "codex",
      thread: { ...thread, accountPool },
      currentAccountKey: accountKey,
      parentPoolId: null,
      projectPoolId: null,
      lastRunEndedAt: thread.latestRun?.completedAt
        ? DateTime.makeUnsafe(thread.latestRun.completedAt)
        : null,
      backgroundWork: (thread.pendingBackgroundTasks?.length ?? 0) > 0,
      midTurnLimit: null,
      choiceMadeAt: thread.accountChoiceAt ?? null,
      now: DateTime.makeUnsafe(now),
      signIns,
      readings,
      turnedOff,
      withoutModel: new Set(
        providers
          .filter(
            (row) =>
              model !== null &&
              model !== "default" &&
              row.models.length > 0 &&
              !row.modelsIncomplete &&
              !row.models.some(
                (candidate) => candidate.slug === model || candidate.aliases?.includes(model),
              ),
          )
          .map((row) => row.instanceId),
      ),
      withoutMemory: new Set(),
    },
    machine?.label ?? m(msg("Machine")),
    (at) => formatAccountTime(at, timestampFormat, now),
    (key) => {
      const entry = fleetAccount(fleet, key);
      return entry === null ? m(msg("Unknown account")) : accountDisplayLabel(entry, fleet, m);
    },
    m,
  );
}

/** A new chat has no thread shell yet, so its picked or pinned account names the sign-in to show. */
export function useDraftAccountInstanceId(
  environmentId: EnvironmentId,
  draftId: DraftId | undefined,
  instanceId: ProviderInstanceId | null,
  cwd: string | null,
): ProviderInstanceId | null {
  const choice = useComposerDraftStore((store) =>
    draftId ? draftLaunchAccount(store.getDraftSession(draftId)).choice : undefined,
  );
  const book = useAtomValue(accountPools.fleetAtom, (sync) =>
    environmentPoolBook(sync, environmentId),
  );
  const { fleet } = useAccountFleet();
  const providers = useProvidersForCwd(environmentId, cwd);
  if (!choice || choice._tag === "automatic") return instanceId;
  const driver = providers.find((row) => row.instanceId === instanceId)?.driver;
  const signedIn = [
    ...fleet.accounts.flatMap((account) => account.signIns),
    ...(book?.instances ?? []),
  ].filter(
    (row) =>
      row.environmentId === environmentId &&
      row.accountKey === choice.accountKey &&
      providers.some(
        (provider) =>
          provider.instanceId === row.instanceId && provider.driver === driver && provider.enabled,
      ),
  );
  return (
    (signedIn.find((row) => row.instanceId === instanceId) ?? signedIn[0])?.instanceId ?? instanceId
  );
}

function ThreadDetailsAccountRows({
  details,
}: {
  readonly details: NonNullable<ReturnType<typeof threadDetailsAccount>>;
}) {
  const m = useMessages();
  const copy = accountPoolCopy.threadDetails;
  const rows = [
    { title: m(copy.account), value: details.account, note: details.accountState },
    { title: m(copy.afterThat), value: details.afterThat, note: details.afterThatNote },
    { title: m(copy.pool), value: details.pool, note: details.poolSource },
  ];
  return (
    <ThreadDetailsSection
      headingId="thread-details-account-heading"
      title={m(copy.account)}
      showHeading={false}
    >
      <dl className="grid gap-0.5 px-2.5 text-xs">
        {rows.map(({ title, value, note }) =>
          value === null ? null : (
            <div
              key={title}
              className="grid min-h-8 grid-cols-[minmax(4.5rem,auto)_minmax(0,1fr)] items-baseline gap-x-2 py-1.5"
            >
              <dt className="text-muted-foreground">{title}</dt>
              <dd className="m-0 min-w-0 text-end wrap-break-word">
                <span dir="auto">{value}</span>
                {note ? (
                  <span dir="auto" className="block text-muted-foreground">
                    {note}
                  </span>
                ) : null}
              </dd>
            </div>
          ),
        )}
      </dl>
    </ThreadDetailsSection>
  );
}

export function ThreadDetailsUsage({
  environmentId,
  providerInstanceId,
  model,
  sources,
  cwd,
  threadId,
  showLimits = true,
}: Omit<ThreadDetailsUsageInput, "contextWindow"> & {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly threadId?: ThreadId;
  readonly showLimits?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const providers = useProvidersForCwd(environmentId, cwd);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const limitsRef = useRef<HTMLDivElement>(null);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const details = useThreadDetailsAccount({
    environmentId,
    threadId,
    providerInstanceId,
    providers,
    model,
    now,
  });
  const accountRows = details && <ThreadDetailsAccountRows details={details} />;
  const limitsShown = showLimits && details?.account !== null;
  const resolved = limitsShown
    ? resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now)
    : null;
  const quotas = limitsShown ? resolveThreadHttpQuotas(providerInstanceId, sources) : [];

  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const limits = resolved?.kind === "instance" ? resolved.limits : undefined;
  const notice = limits && limitsNotice(limits, m);
  const windows =
    resolved?.kind === "pool" ? resolved.windows : notice ? [] : (limits?.windows ?? []);
  const rows = [
    ...windows.map((window) => ({
      key: `${window.kind}:${window.id}`,
      window,
      accountLabel: undefined,
      driver: "members" in window ? window.members[0]?.account.driver : provider?.driver,
    })),
    ...quotas.map((quota) => ({ ...quota, driver: provider?.driver })),
  ];
  const groups = Object.entries(
    Arr.groupBy(rows, ({ driver, accountLabel }) => JSON.stringify([driver, accountLabel])),
  ).map(([key, group]) => {
    const limits = group.map(({ key, window }) => ({
      key,
      reading: limitReading(window, now, showUsed),
    }));
    // Only native Claude windows use seven_day to distinguish the general allowance.
    const { driver, accountLabel } = group[0];
    const weeklyLimits = limits.filter(
      ({ reading }) =>
        reading.window.kind === "weekly" &&
        (accountLabel !== undefined ||
          driver !== "claudeAgent" ||
          reading.window.id === "seven_day"),
    );
    return { key, group, limits, weeklyLimits };
  });
  const [saved, setCollapsed] = useLocalStorage(
    `t3code:thread-details:collapsed-limits:${JSON.stringify([environmentId, providerInstanceId])}`,
    {},
    CollapsedLimitGroups,
  );
  function collapsedGroups(value: typeof saved) {
    if (!isLegacyCollapsed(value)) return value;
    // The old array implicitly marked every other visible group as open.
    return Object.fromEntries([
      ...groups.map(({ key }) => [key, false] as const),
      ...value.map((key) => [key, true] as const),
    ]);
  }
  const collapsed = collapsedGroups(saved);
  if (!resolved && quotas.length === 0) return accountRows;

  const amountText = (percent: number) =>
    showUsed ? gt`${{ used: percent }}% used` : gt`${{ left: percent }}% left`;
  const limitsContent = (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title={gt`Usage limits`}
      showHeading={false}
      data-thread-details-compact-rows={
        limits?.needsUsageAccess || rows.length === 0 ? true : undefined
      }
    >
      <div
        ref={limitsRef}
        className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 gap-y-1 text-xs"
      >
        {limits?.needsUsageAccess && providerInstanceId !== null ? (
          <UsageAccessRow
            environmentId={environmentId}
            instanceId={providerInstanceId}
            providers={providers}
          />
        ) : notice && quotas.length === 0 ? (
          <UsageRow
            label={gt({ context: "usage limits row label" })`Limits`}
            fill={null}
            tone={null}
            value={gt`Unavailable`}
            description={[notice]}
            tooltip={<span className="text-foreground">{notice}</span>}
            opensUsage
          />
        ) : null}
        {groups.map(({ key, group, limits, weeklyLimits }) => {
          const { driver, accountLabel, window: first } = group[0];
          const pool = "members" in first ? first : null;
          const label =
            (driver === provider?.driver && !pool && provider?.displayName?.trim()) ||
            (driver ? (providerClients.get(driver)?.label ?? driver) : gt`Usage limits`);
          const count = pool?.columns.length ?? 1;
          const [weekly] = weeklyLimits;
          const summary = weekly ? [weekly] : limits.length > 3 ? limits.slice(0, 2) : limits;
          const overflow = (weekly ? weeklyLimits : limits).length - summary.length;
          return (
            <Collapsible
              key={key}
              open={!(collapsed[key] ?? Boolean(weekly))}
              onOpenChange={(open) =>
                setCollapsed((current) => ({ ...collapsedGroups(current), [key]: !open }))
              }
              className="col-span-3 min-w-0"
            >
              <CollapsibleTrigger render={<ThreadDetailsControl />} className="group/limits">
                {driver ? (
                  <ProviderInstanceIcon
                    driverKind={driver}
                    displayName={label}
                    iconClassName="size-4"
                  />
                ) : null}
                <span className="flex min-w-0 items-baseline gap-1.5">
                  <span className="truncate">{label}</span>
                  {weekly ? (
                    <span className="truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:hidden">
                      {weekly.reading.window.label}
                    </span>
                  ) : null}
                  {accountLabel ? (
                    <span className="truncate text-xs font-normal text-muted-foreground">
                      {accountLabel}
                    </span>
                  ) : count > 1 ? (
                    <span className="hidden truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:inline">
                      {m(
                        msg`${plural(
                          { count },
                          {
                            one: part`${{ count }} account`,
                            other: part`${{ count }} accounts`,
                          },
                        )}`,
                      )}
                    </span>
                  ) : null}
                </span>
                <span className="ms-auto flex shrink-0 items-center gap-2">
                  <span
                    className={cn(
                      "flex items-center text-xs tabular-nums group-aria-expanded/limits:hidden",
                      weekly ? "gap-1.5" : "gap-3",
                    )}
                  >
                    {summary.map(({ key, reading: { window, displayed, tone } }) => (
                      <span key={key} className={limitValueColor(tone)}>
                        {!weekly && <span className="sr-only">{window.label} </span>}
                        {amountText(displayed)}
                      </span>
                    ))}
                    {overflow > 0 ? (
                      <span className="text-muted-foreground">+{overflow}</span>
                    ) : null}
                  </span>
                  <ChevronDownIcon
                    aria-hidden
                    className={cn(
                      THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                      "-rotate-90 transition-transform group-aria-expanded/limits:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/limits:rotate-90",
                    )}
                  />
                </span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="mx-px flex flex-wrap gap-x-3 gap-y-1 px-2.5 pt-0.5">
                  {limits.flatMap(({ key, reading }) => {
                    const { weeklyMembers } = reading;
                    const props = { anchor: limitsRef, now, showUsed, accountLabel };
                    if (!weeklyMembers) {
                      return <LimitRow key={key} {...props} reading={reading} />;
                    }
                    return weeklyMembers.map((member) => (
                      <LimitRow
                        key={JSON.stringify([key, member.account.key])}
                        {...props}
                        member={member}
                        reading={limitReading(member.window, now, showUsed)}
                      />
                    ));
                  })}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          );
        })}
      </div>
    </ThreadDetailsSection>
  );
  return (
    <>
      {accountRows}
      {limitsContent}
    </>
  );
}

/** Limits that need T3 to read the agent's sign-in, which the user has not allowed yet. */
function UsageAccessRow({
  environmentId,
  instanceId,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canAnswer = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (provider === undefined) return null;
  return (
    <>
      <div className="col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5">
        <span className="text-muted-foreground">
          {gt({ context: "usage limits row label" })`Limits`}
        </span>
        <span className="col-span-2 text-end">
          {canAnswer ? (
            <Button size="micro" variant="outline" onClick={() => setOpen(true)}>
              {gt({ context: "allow reading an agent's usage limits" })`Set up`}
            </Button>
          ) : (
            <span className="text-muted-foreground">{gt`Unavailable`}</span>
          )}
        </span>
      </div>
      {open ? (
        <UsageAccessDialog
          prompts={[
            {
              environmentId,
              environmentLabel: "",
              instanceId,
              driver: provider.driver,
            },
          ]}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  );
}

/** The thread's context window. The bar fills as context is used; the tick marks auto-compaction. */
export function ThreadDetailsContext({ usage }: { readonly usage: ContextWindowSnapshot }) {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const { inputTokens = null, cachedInputTokens = null, outputTokens = null } = usage;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const usedTokens = formatContextWindowTokens(usage.usedTokens, locale);
  // NVDA splits browse mode lines at 100 characters, so the spoken details stay shorter than the tooltip.
  const description = [
    maxTokens !== null
      ? gt`${{ used: usedTokens }} of ${{ max: formatContextWindowTokens(maxTokens, locale) }} tokens`
      : null,
    inputTokens !== null
      ? gt`Input: ${{ tokens: formatContextWindowTokens(inputTokens, locale) }}`
      : null,
    inputTokens !== null && cachedInputTokens !== null && cachedInputTokens > 0
      ? gt({
          context: "input tokens read from the cache",
        })`Cached: ${{ tokens: formatContextWindowTokens(cachedInputTokens, locale) }}`
      : null,
    outputTokens !== null
      ? gt`Output: ${{ tokens: formatContextWindowTokens(outputTokens, locale) }}`
      : null,
    threshold !== null && threshold > 0
      ? gt({
          context: "token count at which the context is compacted automatically",
        })`Compacts at ${{ tokens: formatContextWindowTokens(threshold, locale) }}`
      : null,
  ].filter((detail) => detail !== null);
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "context window row label" })`Context`}
          fill={used}
          tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
          tick={tick}
          muted
          value={
            maxTokens !== null
              ? `${usedTokens} / ${formatContextWindowTokens(maxTokens, locale)}`
              : usedTokens
          }
          ariaValue={used !== null ? gt`${{ used }}% used` : gt`${{ usedTokens }} tokens used`}
          description={description}
          tooltip={
            <>
              <span className="text-foreground">
                {used !== null
                  ? gt`Context: ${{ used }}% used`
                  : gt`Context: ${{ usedTokens }} tokens used`}
              </span>
              {maxTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`${{ used: usage.usedTokens.toLocaleString(locale) }} of ${{ max: maxTokens.toLocaleString(locale) }} tokens`}
                </span>
              ) : null}
              {inputTokens !== null ? (
                <span className="text-muted-foreground">
                  {cachedInputTokens !== null && cachedInputTokens > 0
                    ? gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}, ${{ cached: cachedInputTokens.toLocaleString(locale) }} cached`
                    : gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}`}
                </span>
              ) : null}
              {outputTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`Output: ${{ tokens: outputTokens.toLocaleString(locale) }}`}
                </span>
              ) : null}
              {threshold !== null && threshold > 0 ? (
                <span className="text-muted-foreground">
                  {formatContextWindowCompactionMessage(threshold, m, locale)}
                </span>
              ) : null}
            </>
          }
        />
      </div>
    </ThreadDetailsSection>
  );
}

function limitReading(
  window: ServerProviderUsageWindow | LimitPoolWindow,
  now: number,
  showUsed: boolean,
) {
  const pool = "members" in window ? window : null;
  const weeklyMembers =
    pool?.kind === "weekly" && pool.columns.length > 1
      ? pool.columns.filter((column) => column.window !== null)
      : null;
  let left = pool ? pool.remainingPercent : remainingPercent(window);
  if (weeklyMembers) {
    // The Usage page weights some plans by capacity. Here each reporting account counts once.
    const used = weeklyMembers.reduce((sum, member) => sum + member.window.usedPercent, 0);
    left = Math.round(100 - used / weeklyMembers.length);
  }
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const pace = pool ? pool.pace : paceOf(window, now);
  const timeLeft = pool ? pool.paceRemainingPercent : paceRemainingPercent(window, now);
  const next = pool && nextPoolReset(pool, now);
  // A pooled limit can be ahead on average but refill before it runs out.
  const untilReset = pool ? next && paceRemainingPercent(next.member.window, now) : timeLeft;
  const ahead =
    pace === "ahead" && left > 0 && untilReset !== null && left < untilReset && untilReset < 100;
  const tone = limitTone(left, ahead);
  return { window, pool, weeklyMembers, left, displayed, pace, timeLeft, next, ahead, tone };
}

function limitValueColor(tone: UsageTone) {
  return tone === "error"
    ? "text-error-foreground"
    : tone === "warning"
      ? "text-warning-foreground"
      : "text-foreground";
}

function LimitRow({
  anchor,
  reading,
  member,
  now,
  accountLabel,
  showUsed,
}: {
  readonly anchor: RefObject<HTMLDivElement | null>;
  readonly reading: ReturnType<typeof limitReading>;
  readonly member?: LimitPoolMember;
  readonly now: number;
  readonly accountLabel: string | undefined;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { window, pool, left, displayed, pace, timeLeft, next, ahead, tone } = reading;
  const accounts = pool?.members.length ?? 1;
  const from = member ? poolSources({ members: [member] }) : pool && poolSources(pool);
  const name = member?.account.displayName ?? member?.account.email;
  const chip = name?.includes("@") ? name : null;
  const identity = chip ? gt`Account ${{ initials: accountInitials(chip) }}` : name;
  const sourceLabels = from
    ? [...from.hubs, ...(from.signedIn ? [gt`Signed-in accounts`] : [])]
    : [];
  const tick = timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed);
  const resetsAt = "members" in window ? next?.member.window.resetsAt : window.resetsAt;
  const resetAt = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  const reset =
    resetsAt && resetAt > now
      ? {
          duration: formatDuration(resetAt - now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
        }
      : null;
  const timing = [
    pace && timeLeft !== null
      ? `${m(PACE_LABEL[pace])} · ${gt`${{ timeLeft }}% of the window left`}`
      : null,
    reset
      ? accounts > 1 && next
        ? gt`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
        : gt`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
      : null,
    sourceLabels.length > 0 ? gt`From ${{ sources: sourceLabels.join(", ") }}` : null,
  ].filter((detail) => detail !== null);
  const account = identity || accountLabel;
  const details = account ? [account, ...timing] : timing;
  const title = showUsed
    ? accounts > 1
      ? gt`${{ label: window.label }}: ${{ used: displayed }}% used across ${{ accounts }} accounts`
      : gt`${{ label: window.label }}: ${{ used: displayed }}% used`
    : accounts > 1
      ? gt`${{ label: window.label }}: ${{ left }}% left across ${{ accounts }} accounts`
      : gt`${{ label: window.label }}: ${{ left }}% left`;
  const ariaValue = showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`;
  const wide = member !== undefined || window.label.length > 9 || window.label.includes("·");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            onClick={openUsageLimits}
            // A description is only read on focus, so NVDA browse mode would skip these details.
            aria-label={[
              accounts > 1 ? title : gt`${{ label: window.label }}: ${{ value: ariaValue }}`,
              ...timing,
              ...(account ? [account] : []),
            ].join(". ")}
            className={cn(
              "relative isolate flex min-h-8 min-w-[min(7rem,100%)] grow items-center justify-between gap-1 rounded-md px-2 py-1 text-foreground/80 outline-none hover:text-foreground hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:bg-black/[0.06] data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:active:bg-white/[0.12] dark:data-popup-open:bg-white/[0.08]",
              wide ? "basis-full" : "basis-[45%]",
            )}
          />
        }
      >
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit] bg-foreground/[0.035] dark:bg-foreground/[0.055]"
        >
          <span
            className={cn(
              "absolute inset-y-0 start-0",
              tone === "error"
                ? "bg-error/15"
                : tone === "warning"
                  ? "bg-warning/15"
                  : "bg-foreground/10",
            )}
            style={{ width: `${displayed}%` }}
          />
          {tick !== null ? (
            <span
              className="absolute inset-y-0 w-px border-y-5 border-foreground/50"
              style={{ insetInlineStart: `clamp(3px, ${tick}%, calc(100% - 4px))` }}
            />
          ) : null}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 wrap-anywhere">
          {window.label}
          {chip ? (
            <AccountChip email={chip} />
          ) : name ? (
            <span className="truncate text-muted-foreground">{name}</span>
          ) : null}
        </span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-0.5 font-medium tabular-nums",
            limitValueColor(tone),
            tone && "light:brightness-85",
          )}
        >
          {ahead ? <TrendingUpIcon className="size-3" aria-hidden /> : null}
          {ariaValue}
        </span>
      </TooltipTrigger>
      <TooltipPopup anchor={anchor} side="left" sideOffset={16} describesTrigger={false}>
        <div className="flex flex-col gap-0.5 text-muted-foreground">
          <span className="text-foreground">{title}</span>
          {details.map((detail) => (
            <span key={detail}>{detail}</span>
          ))}
          <span>{gt`Open usage`}</span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. With `opensUsage` it links to the usage page. */
export function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  description = [],
  tooltip,
  muted = false,
  opensUsage = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  /** Tooltip details a screen reader reads after the value, as part of the row's name. */
  readonly description?: readonly string[];
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
  readonly opensUsage?: boolean;
}) {
  const gt = useGT();
  // A description is only read on focus, so NVDA browse mode would skip these details.
  const rowProps = {
    "aria-label": [gt`${{ label }}: ${{ value: ariaValue }}`, ...description].join(". "),
    className: cn(
      "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
      opensUsage
        ? "group cursor-pointer active:bg-black/[0.06] dark:active:bg-white/[0.12]"
        : "cursor-default",
    ),
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          opensUsage ? (
            <Link to="/usage" onClick={openUsageLimits} {...rowProps} />
          ) : (
            // Without a role, NVDA browse mode ignores the label and reads the visible text.
            <div role="img" tabIndex={0} {...rowProps} />
          )
        }
      >
        <span className="max-w-28 truncate text-muted-foreground group-hover:text-foreground">
          {label}
        </span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20 forced-colors:outline">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  "forced-colors:bg-[Highlight]",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "text-end font-medium whitespace-nowrap tabular-nums",
            fill === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : fill === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value}
        </span>
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16} describesTrigger={description.length === 0}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          {opensUsage ? <span className="text-muted-foreground">{gt`Open usage`}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
