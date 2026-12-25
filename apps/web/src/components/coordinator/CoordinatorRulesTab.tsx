import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  CoordinatorError,
  type CoordinatorSnapshot,
  type CoordinatorWatch,
  type EnvironmentId,
  type RuleEffect,
  type RuleId,
  type StandingOrder,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  ArrowRightLeftIcon,
  BellOffIcon,
  CalendarClockIcon,
  CircleAlertIcon,
  CircleDollarSignIcon,
  CircleXIcon,
  CpuIcon,
  EyeIcon,
  FlagIcon,
  GaugeIcon,
  HandIcon,
  HourglassIcon,
  MessageCircleQuestionMarkIcon,
  MessageSquareIcon,
  PauseIcon,
  SplitIcon,
  TimerIcon,
  Undo2Icon,
  VolumeXIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import {
  removeCoordinatorWatch,
  retireCoordinatorStandingOrder,
  setCoordinatorRuleEffect,
  snoozeCoordinatorRule,
  upsertCoordinatorStandingOrder,
} from "../../rpc/coordinator";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { RULE_LABELS, showFact, type SettledFeed } from "./coordinatorView.logic";
import { UnknownSince } from "./UnknownSince";
import { useCoordinatorReadOnly } from "./coordinatorReadOnly";
import { useCoordinatorFeed, useCoordinatorNow, type CoordinatorFeed } from "./useCoordinator";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const AXIS_HOURS = [0, 6, 12, 18, 24] as const;
const EFFECTS = ["now", "batch", "panel"] as const satisfies ReadonlyArray<RuleEffect>;
const SKELETON_ROWS = 5;
const RULES_SECTION_ID = "coordinator-rules";

const RULE_ICONS: Record<RuleId, LucideIcon> = {
  "thread-failed": CircleXIcon,
  "usage-limit-hit": GaugeIcon,
  "thread-asks-question": MessageCircleQuestionMarkIcon,
  "decision-opened": SplitIcon,
  "machine-overloaded": CpuIcon,
  "process-silent": VolumeXIcon,
  "idle-nothing-to-wait-on": HourglassIcon,
  "test-run-under-share": TimerIcon,
  "pull-request-green-in-grant": PullRequestGlyph.pullRequest,
  "pause-reached-end": PauseIcon,
  "deadline-passed": CalendarClockIcon,
  "routing-drift": ArrowRightLeftIcon,
  "thread-spend": CircleDollarSignIcon,
  "person-messaged-thread": MessageSquareIcon,
  "agent-message": MessageSquareIcon,
  "person-acted-on-call": HandIcon,
  "watch-due": EyeIcon,
  "friction-flag-opened": FlagIcon,
};

const isCoordinatorError = Schema.is(CoordinatorError);

type RowState =
  | { readonly kind: "idle" }
  | { readonly kind: "pending" }
  | { readonly kind: "refused"; readonly detail: string }
  | {
      readonly kind: "unconfirmed";
      readonly generation: string;
      readonly send: () => Promise<AtomCommandResult<unknown, unknown>>;
    };

/**
 * One row's command lifecycle. A control is driven by the snapshot alone, so a refusal needs no
 * rollback; a reply lost with the socket holds the control until the next snapshot settles it.
 */
export function useRowCommand(generation: string) {
  const gt = useGT();
  const [state, setState] = useState<RowState>({ kind: "idle" });

  const run = async (send: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setState({ kind: "pending" });
    const result = await send();
    if (result._tag === "Success") {
      setState({ kind: "idle" });
    } else if (isAtomCommandOutcomeUnknown(result)) {
      setState({ kind: "unconfirmed", generation, send });
    } else {
      const error = squashAtomCommandFailure(result);
      setState({
        kind: "refused",
        detail: isCoordinatorError(error)
          ? error.detail
          : error instanceof Error
            ? error.message
            : gt`The coordinator did not accept the change.`,
      });
    }
    return result._tag === "Success";
  };

  const unconfirmed = state.kind === "unconfirmed" && state.generation === generation;
  return {
    run,
    busy: state.kind === "pending" || unconfirmed,
    notice: (state.kind === "refused" || unconfirmed ? state : null) as Extract<
      RowState,
      { kind: "refused" | "unconfirmed" }
    > | null,
    retry: unconfirmed ? () => run(state.send) : null,
  };
}

export function RowNotice({
  notice,
  retry,
}: {
  readonly notice: ReturnType<typeof useRowCommand>["notice"];
  readonly retry: (() => Promise<boolean>) | null;
}) {
  const gt = useGT();
  if (notice === null) return null;
  return (
    <p
      role="alert"
      className="col-span-full flex items-center gap-1.5 text-xs text-destructive-foreground"
    >
      <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0">
        {notice.kind === "refused" ? notice.detail : gt`Not confirmed`}
      </span>
      {notice.kind === "unconfirmed" && retry !== null ? (
        <Button size="xs" variant="ghost" onClick={() => void retry()}>
          {gt`Retry`}
        </Button>
      ) : null}
    </p>
  );
}

export function ReconnectingGate({
  lost,
  children,
}: {
  readonly lost: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const readOnly = useCoordinatorReadOnly();
  if (!lost && !readOnly) return children;
  return (
    <Tooltip>
      <TooltipTrigger delay={200} render={<span tabIndex={0} className="inline-flex" />}>
        {children}
      </TooltipTrigger>
      <TooltipPopup>{lost ? gt`Reconnecting` : gt`Read-only access`}</TooltipPopup>
    </Tooltip>
  );
}

export function SectionHeading({
  title,
  count,
  aside,
}: {
  readonly title: ReactNode;
  readonly count: number;
  readonly aside?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-2 px-4 pt-3 pb-2 text-xs font-medium text-muted-foreground">
      <span>{title}</span>
      <span className="font-normal tabular-nums">{count}</span>
      {aside === undefined ? null : (
        <span className="ms-auto inline-flex items-center gap-1.5 font-normal">{aside}</span>
      )}
    </div>
  );
}

function SectionCount({ count }: { readonly count: number }) {
  return <span className="text-xs tabular-nums text-muted-foreground">{count}</span>;
}

export function TabSkeleton() {
  return (
    <div aria-busy className="flex flex-col gap-1">
      {Array.from({ length: SKELETON_ROWS }, (_, index) => (
        <div key={index} data-skeleton-row="" className="grid gap-2 px-4 py-3">
          <Skeleton className="h-2.5 w-2/5" />
          <Skeleton className="h-2.5 w-4/5" />
        </div>
      ))}
    </div>
  );
}

export function FeedNotice({ feed }: { readonly feed: CoordinatorFeed }) {
  const gt = useGT();
  if (feed.kind === "failed") {
    return (
      <div role="alert" className="flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground">
        <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0">{feed.detail}</span>
        <Button size="xs" variant="outline" onClick={feed.retry}>
          {gt`Retry`}
        </Button>
      </div>
    );
  }
  if (feed.kind !== "unavailable") return null;
  return (
    <p className="px-4 py-3 text-xs text-muted-foreground">
      {feed.reason === "not-supported"
        ? gt`This server has no coordinator.`
        : feed.reason === "not-configured"
          ? gt`The coordinator is not set up on this server.`
          : gt`You do not have permission to see the coordinator.`}
    </p>
  );
}

function useClockText(now: Date) {
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  return (iso: string) =>
    formatDayAwareTimestamp(iso, timestampFormat, now.getTime(), undefined, m);
}

const dayStartOf = (now: Date) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

const percent = (fraction: number) => `${(fraction * 100).toFixed(3)}%`;

/** Where a moment falls on today's 24 hours, or null when it is on another day. */
const dayFraction = (iso: string, dayStart: number): number | null => {
  const at = Date.parse(iso);
  if (!Number.isFinite(at) || at < dayStart || at > dayStart + DAY_MS) return null;
  return (at - dayStart) / DAY_MS;
};

/** Focusable with `label` as its name; without one it is a mouse-only mark, aria-hidden. */
function Tip({
  text,
  label,
  className,
  style,
  marker,
  children,
}: {
  readonly text: ReactNode;
  readonly label?: string;
  readonly className: string;
  readonly style?: React.CSSProperties;
  readonly marker: string;
  readonly children?: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          label === undefined ? (
            <i aria-hidden className={className} style={style} {...{ [marker]: "" }} />
          ) : (
            <i
              role="img"
              tabIndex={0}
              aria-label={label}
              className={className}
              style={style}
              {...{ [marker]: "" }}
            />
          )
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup>{text}</TooltipPopup>
    </Tooltip>
  );
}

interface StripProps {
  readonly now: Date;
  readonly fires?: ReadonlyArray<{ readonly at: string; readonly summary: string }>;
  readonly window?: { readonly from: string; readonly to: string; readonly label: string } | null;
  readonly diamond?: { readonly at: string; readonly label: string } | null;
  readonly firedLabel?: (at: string) => string;
}

function DayStrip({ now, fires = [], window = null, diamond = null, firedLabel }: StripProps) {
  const dayStart = dayStartOf(now);
  const nowFraction = (now.getTime() - dayStart) / DAY_MS;
  let windowBox: { left: number; width: number } | null = null;
  if (window !== null) {
    const from = Date.parse(window.from);
    const to = Date.parse(window.to);
    const left = Math.max(from, dayStart);
    const right = Math.min(to, dayStart + DAY_MS);
    if (Number.isFinite(from) && Number.isFinite(to) && right > left) {
      windowBox = { left: (left - dayStart) / DAY_MS, width: (right - left) / DAY_MS };
    }
  }
  const diamondFraction = diamond === null ? null : dayFraction(diamond.at, dayStart);

  return (
    <span className="relative block h-3.5">
      <span aria-hidden className="absolute inset-x-0 top-[7px] h-px bg-border" />
      {windowBox === null || window === null ? null : (
        <Tip
          marker="data-window"
          text={window.label}
          label={window.label}
          className="absolute top-[3px] h-[9px] rounded-sm bg-foreground/10"
          style={{ left: percent(windowBox.left), width: percent(windowBox.width) }}
        />
      )}
      {fires.map((fire) => {
        const fraction = dayFraction(fire.at, dayStart);
        if (fraction === null) return null;
        return (
          <Tip
            key={fire.at}
            marker="data-fire"
            text={
              <>
                <span className="block">{firedLabel?.(fire.at)}</span>
                <span className="block text-muted-foreground">{fire.summary}</span>
              </>
            }
            className="absolute top-0 flex h-3.5 w-2 -translate-x-1/2 justify-center"
            style={{ left: percent(fraction) }}
          >
            <span aria-hidden className="mt-0.5 block h-[11px] w-0.5 rounded-sm bg-foreground/60" />
          </Tip>
        );
      })}
      {diamond === null || diamondFraction === null ? null : (
        <Tip
          marker="data-diamond"
          text={diamond.label}
          label={diamond.label}
          className="absolute top-1 size-[7px] -translate-x-1/2 rotate-45 rounded-xs bg-foreground"
          style={{ left: percent(diamondFraction) }}
        />
      )}
      <span
        aria-hidden
        data-now=""
        className="absolute top-0 h-3.5 w-px bg-foreground/70"
        style={{ left: percent(Math.min(Math.max(nowFraction, 0), 1)) }}
      />
    </span>
  );
}

function HourAxis() {
  return (
    <div
      aria-hidden
      className="grid h-7 grid-cols-[1rem_minmax(0,1fr)_11.5rem] items-end gap-x-2.5 px-4 pb-1 text-2xs leading-4 text-muted-foreground"
    >
      <span />
      <span className="relative h-4 tabular-nums">
        {AXIS_HOURS.map((hour) => (
          <span
            key={hour}
            className={
              hour === 0
                ? "absolute"
                : hour === 24
                  ? "absolute -translate-x-full"
                  : "absolute -translate-x-1/2"
            }
            style={{ left: percent(hour / 24) }}
          >
            {String(hour).padStart(2, "0")}
          </span>
        ))}
      </span>
      <span />
    </div>
  );
}

const ROW_GRID =
  "grid grid-cols-[1rem_minmax(0,1fr)_11.5rem] items-center gap-x-2.5 gap-y-0.5 px-4 pt-2 pb-1.5";

function RuleRow({
  rule,
  feed,
  environmentId,
  now,
}: {
  readonly rule: CoordinatorSnapshot["rules"][number];
  readonly feed: SettledFeed;
  readonly environmentId: EnvironmentId;
  readonly now: Date;
}) {
  const gt = useGT();
  const m = useMessages();
  const clock = useClockText(now);
  const lost = feed.kind === "lost";
  const unknownSince = rule.unreadableSince ?? (lost ? feed.snapshot.generatedAt : undefined);
  const command = useRowCommand(feed.snapshot.generatedAt);
  const setEffect = useAtomCommand(setCoordinatorRuleEffect, { reportFailure: false });
  const snooze = useAtomCommand(snoozeCoordinatorRule, { reportFailure: false });
  const Icon = RULE_ICONS[rule.id];
  const name = m(RULE_LABELS[rule.id]);
  const snoozed =
    !lost && rule.snoozedUntil !== null && Date.parse(rule.snoozedUntil) > now.getTime();
  const cache = showFact(feed.snapshot.cacheWindow, feed, now);
  const nextBatchAt = lost ? null : feed.snapshot.nextBatchAt;

  const effectLabels: Record<RuleEffect, string> = {
    now: gt`Now`,
    batch: gt`Batch`,
    panel: gt`Panel`,
  };
  const effectHints: Record<RuleEffect, string> = {
    now: gt`Wakes the coordinator now`,
    batch: gt`Batched into the next wake`,
    panel: gt`Panel only`,
  };
  const readOnly = useCoordinatorReadOnly();
  const disabled = lost || readOnly || command.busy;
  const fireCount = rule.firesToday.length;
  const firesToday = gt`${plural(
    { count: fireCount },
    {
      one: part`${{ count: fireCount }} fire today`,
      other: part`${{ count: fireCount }} fires today`,
    },
  )}`;

  return (
    <div data-rule={rule.id} data-snoozed={snoozed ? "" : undefined} className={ROW_GRID}>
      <Icon aria-hidden className={`size-4 text-icon-muted ${snoozed ? "opacity-50" : ""}`} />
      <span
        className={`flex min-w-0 items-center gap-1.5 text-sm font-medium ${snoozed ? "opacity-50" : ""}`}
      >
        <span className="truncate">{name}</span>
        {!lost && rule.effect !== rule.defaultEffect ? (
          <Tooltip>
            <TooltipTrigger
              delay={200}
              render={
                <span
                  role="img"
                  tabIndex={0}
                  data-default-dot=""
                  aria-label={gt`Default: ${{ effect: effectLabels[rule.defaultEffect] }}`}
                  className="size-1.5 shrink-0 rounded-full bg-foreground/50"
                />
              }
            />
            <TooltipPopup>
              {gt`Default: ${{ effect: effectLabels[rule.defaultEffect] }}`}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </span>
      <span className="justify-self-end">
        <ReconnectingGate lost={lost}>
          <ToggleGroup
            aria-label={gt`Effect of ${{ rule: name }}`}
            disabled={disabled}
            value={lost ? [] : [rule.effect]}
            onValueChange={(next) => {
              const effect = EFFECTS.find((candidate) => candidate === next[0]) ?? rule.effect;
              if (effect === rule.effect && rule.unreadableSince === undefined) return;
              void command.run(() =>
                setEffect({ environmentId, input: { ruleId: rule.id, effect } }),
              );
            }}
          >
            {EFFECTS.map((effect) => (
              <Tooltip key={effect}>
                <TooltipTrigger delay={200} render={<Toggle value={effect} />}>
                  {effectLabels[effect]}
                </TooltipTrigger>
                <TooltipPopup>{effectHints[effect]}</TooltipPopup>
              </Tooltip>
            ))}
          </ToggleGroup>
        </ReconnectingGate>
      </span>

      <span />
      <span className={snoozed ? "opacity-50" : undefined}>
        {unknownSince !== undefined ? (
          <UnknownSince since={unknownSince} source="coordinator" />
        ) : (
          <DayStrip
            now={now}
            fires={rule.firesToday}
            firedLabel={(at) => gt`Fired ${{ time: clock(at) }}`}
            window={
              rule.effect === "batch" &&
              cache.kind === "known" &&
              cache.value.lastModelCallAt !== null &&
              cache.value.lapsesAt !== null
                ? {
                    from: cache.value.lastModelCallAt,
                    to: cache.value.lapsesAt,
                    label:
                      cache.value.windowSeconds === 3600
                        ? gt`1-hour cache window ${{ from: clock(cache.value.lastModelCallAt) }}–${{ to: clock(cache.value.lapsesAt) }}`
                        : gt`5-minute cache window ${{ from: clock(cache.value.lastModelCallAt) }}–${{ to: clock(cache.value.lapsesAt) }}`,
                  }
                : null
            }
            diamond={
              rule.effect === "batch" && nextBatchAt !== null
                ? { at: nextBatchAt, label: gt`Next batch ${{ time: clock(nextBatchAt) }}` }
                : null
            }
          />
        )}
      </span>
      <span className="inline-flex items-center gap-1 justify-self-end">
        {lost ? null : (
          <Tooltip>
            <TooltipTrigger
              delay={200}
              render={
                <span
                  role="img"
                  tabIndex={0}
                  data-fire-count=""
                  aria-label={
                    rule.firesToday.length === 0
                      ? firesToday
                      : `${firesToday}: ${rule.firesToday
                          .map(
                            (fire) => `${gt`Fired ${{ time: clock(fire.at) }}`} · ${fire.summary}`,
                          )
                          .join(", ")}`
                  }
                  className={`min-w-3.5 text-right text-xs tabular-nums ${
                    rule.firesToday.length === 0 ? "text-muted-foreground" : ""
                  }`}
                />
              }
            >
              {rule.firesToday.length}
            </TooltipTrigger>
            <TooltipPopup>
              {rule.firesToday.length === 0
                ? firesToday
                : rule.firesToday.map((fire) => (
                    <span key={fire.at} className="block">
                      {gt`Fired ${{ time: clock(fire.at) }}`}
                      <span className="text-muted-foreground"> · {fire.summary}</span>
                    </span>
                  ))}
            </TooltipPopup>
          </Tooltip>
        )}
        <ReconnectingGate lost={lost}>
          <Tooltip>
            <TooltipTrigger
              delay={200}
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={disabled}
                  aria-label={
                    snoozed && rule.snoozedUntil !== null
                      ? gt`Snoozed until ${{ time: clock(rule.snoozedUntil) }} · unsnooze`
                      : gt`Snooze 1 h`
                  }
                  onClick={() =>
                    void command.run(() =>
                      snooze({
                        environmentId,
                        input: {
                          ruleId: rule.id,
                          until: snoozed ? null : new Date(now.getTime() + HOUR_MS).toISOString(),
                        },
                      }),
                    )
                  }
                />
              }
            >
              {snoozed ? <Undo2Icon /> : <BellOffIcon />}
            </TooltipTrigger>
            <TooltipPopup>
              {snoozed && rule.snoozedUntil !== null
                ? gt`Snoozed until ${{ time: clock(rule.snoozedUntil) }} · unsnooze`
                : gt`Snooze 1 h`}
            </TooltipPopup>
          </Tooltip>
        </ReconnectingGate>
      </span>
      <RowNotice notice={command.notice} retry={command.retry} />
    </div>
  );
}

function WatchRow({
  watch,
  feed,
  environmentId,
  now,
}: {
  readonly watch: CoordinatorWatch;
  readonly feed: SettledFeed;
  readonly environmentId: EnvironmentId;
  readonly now: Date;
}) {
  const gt = useGT();
  const clock = useClockText(now);
  const lost = feed.kind === "lost";
  const command = useRowCommand(feed.snapshot.generatedAt);
  const remove = useAtomCommand(removeCoordinatorWatch, { reportFailure: false });
  const readOnly = useCoordinatorReadOnly();

  return (
    <div data-watch={watch.id} className={ROW_GRID}>
      <EyeIcon aria-hidden className="size-4 text-icon-muted" />
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={<span tabIndex={0} className="truncate text-sm font-medium" />}
        >
          {watch.label}
        </TooltipTrigger>
        <TooltipPopup>{watch.condition}</TooltipPopup>
      </Tooltip>
      <span className="justify-self-end text-xs tabular-nums text-muted-foreground">
        {lost ? null : gt`by ${{ time: clock(watch.dueAt) }}`}
      </span>
      <span />
      <span>
        {lost ? (
          <UnknownSince since={feed.snapshot.generatedAt} source="coordinator" />
        ) : (
          <DayStrip
            now={now}
            diamond={{ at: watch.dueAt, label: gt`Due ${{ time: clock(watch.dueAt) }}` }}
          />
        )}
      </span>
      <span className="inline-flex items-center justify-self-end">
        <ReconnectingGate lost={lost}>
          <Tooltip>
            <TooltipTrigger
              delay={200}
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={lost || readOnly || command.busy}
                  aria-label={gt`Remove`}
                  onClick={() =>
                    void command.run(() => remove({ environmentId, input: { id: watch.id } }))
                  }
                />
              }
            >
              <XIcon />
            </TooltipTrigger>
            <TooltipPopup>{gt`Remove`}</TooltipPopup>
          </Tooltip>
        </ReconnectingGate>
      </span>
      <RowNotice notice={command.notice} retry={command.retry} />
    </div>
  );
}

function OrderRow({
  order,
  feed,
  environmentId,
  now,
}: {
  readonly order: StandingOrder;
  readonly feed: SettledFeed;
  readonly environmentId: EnvironmentId;
  readonly now: Date;
}) {
  const gt = useGT();
  const clock = useClockText(now);
  const lost = feed.kind === "lost";
  const command = useRowCommand(feed.snapshot.generatedAt);
  const retire = useAtomCommand(retireCoordinatorStandingOrder, { reportFailure: false });
  const readOnly = useCoordinatorReadOnly();
  const when = clock(order.createdAt);

  return (
    <div
      data-order={order.id}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 px-4 py-2"
    >
      <span className="min-w-0 text-sm">{order.text}</span>
      <ReconnectingGate lost={lost}>
        <Button
          size="xs"
          variant="ghost"
          disabled={lost || readOnly || command.busy}
          onClick={() => void command.run(() => retire({ environmentId, input: { id: order.id } }))}
        >
          {gt`Retire`}
        </Button>
      </ReconnectingGate>
      <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="outline" size="sm">
          {order.scope.kind === "all-overseen"
            ? gt`all coordinated threads`
            : gt`${plural(
                { count: order.scope.threadIds.length },
                {
                  one: part`${{ count: order.scope.threadIds.length }} thread`,
                  other: part`${{ count: order.scope.threadIds.length }} threads`,
                },
              )}`}
        </Badge>
        <span className="truncate">
          {order.createdBy === "person"
            ? gt`Set by you ${{ when }}`
            : order.forPerson === true
              ? gt`Recorded for you by the coordinator ${{ when }}`
              : gt`Set by the coordinator ${{ when }}`}
        </span>
      </span>
      <RowNotice notice={command.notice} retry={command.retry} />
    </div>
  );
}

function AddOrder({
  feed,
  environmentId,
}: {
  readonly feed: SettledFeed;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const lost = feed.kind === "lost";
  const [text, setText] = useState("");
  const command = useRowCommand(feed.snapshot.generatedAt);
  const upsert = useAtomCommand(upsertCoordinatorStandingOrder, { reportFailure: false });
  const readOnly = useCoordinatorReadOnly();
  const trimmed = text.trim();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (trimmed === "" || lost || readOnly || command.busy) return;
    const accepted = await command.run(() =>
      upsert({ environmentId, input: { text: trimmed, scope: { kind: "all-overseen" } } }),
    );
    if (accepted) setText("");
  };

  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="flex flex-wrap items-center gap-2 px-4 py-2.5"
    >
      <ReconnectingGate lost={lost}>
        <Input
          aria-label={gt`Add order`}
          placeholder={gt`Add a standing order`}
          maxLength={500}
          size="sm"
          className="min-w-0 flex-1"
          disabled={lost || readOnly || command.busy}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={lost || readOnly || command.busy || trimmed === ""}
        >
          {gt`Add order`}
        </Button>
      </ReconnectingGate>
      <RowNotice notice={command.notice} retry={command.retry} />
    </form>
  );
}

function RulesBody({
  feed,
  environmentId,
  now,
}: {
  readonly feed: SettledFeed;
  readonly environmentId: EnvironmentId;
  readonly now: Date;
}) {
  const gt = useGT();
  const clock = useClockText(now);
  const { snapshot } = feed;
  const cache = showFact(snapshot.cacheWindow, feed, now);
  const watches = snapshot.watches.filter(
    (watch) => watch.removedAt === null && watch.firedAt === null,
  );
  const orders = snapshot.standingOrders.filter((order) => order.retiredAt === null);
  const nextBatchAt = feed.kind === "live" ? snapshot.nextBatchAt : null;

  return (
    <SettingsSection
      id={RULES_SECTION_ID}
      title={gt`Rules`}
      titleAction={<SectionCount count={snapshot.rules.length} />}
      headerAction={
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          {cache.kind === "unknown" ? (
            <UnknownSince since={cache.since} source={cache.source} />
          ) : (
            <>
              <span
                aria-hidden
                data-cache-swatch=""
                className="inline-block h-[9px] w-3.5 rounded-sm bg-foreground/10"
              />
              <span>{cache.value.windowSeconds === 3600 ? gt`cache 1h` : gt`cache 5m`}</span>
            </>
          )}
          {nextBatchAt === null ? null : (
            <Tooltip>
              <TooltipTrigger
                delay={200}
                render={
                  <span
                    tabIndex={0}
                    data-next-batch=""
                    className="inline-flex items-center gap-1 tabular-nums"
                  />
                }
              >
                <span
                  aria-hidden
                  className="inline-block size-[7px] rotate-45 rounded-xs bg-foreground"
                />
                <span>{clock(nextBatchAt)}</span>
                <span>{snapshot.pendingBatch}</span>
              </TooltipTrigger>
              <TooltipPopup>
                {gt`Next batch ${{ time: clock(nextBatchAt) }} · ${{ count: snapshot.pendingBatch }} pending`}
              </TooltipPopup>
            </Tooltip>
          )}
        </span>
      }
    >
      {snapshot.rules.length === 0 ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">{gt`No rules`}</p>
      ) : (
        <>
          <HourAxis />
          {snapshot.rules.map((rule) => (
            <RuleRow
              key={rule.id}
              rule={rule}
              feed={feed}
              environmentId={environmentId}
              now={now}
            />
          ))}
        </>
      )}

      <SectionHeading
        title={gt`Coordinator's watches`}
        count={watches.length}
        aside={gt`panel only`}
      />
      {watches.map((watch) => (
        <WatchRow
          key={watch.id}
          watch={watch}
          feed={feed}
          environmentId={environmentId}
          now={now}
        />
      ))}

      <SectionHeading title={gt`Standing orders`} count={orders.length} />
      {orders.map((order) => (
        <OrderRow
          key={order.id}
          order={order}
          feed={feed}
          environmentId={environmentId}
          now={now}
        />
      ))}
      <AddOrder feed={feed} environmentId={environmentId} />
    </SettingsSection>
  );
}

export function CoordinatorRulesTab({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const feed = useCoordinatorFeed(environmentId);
  const now = useCoordinatorNow(environmentId);

  if (feed.kind === "live" || feed.kind === "lost") {
    return <RulesBody feed={feed} environmentId={environmentId} now={now} />;
  }
  return (
    <SettingsSection id={RULES_SECTION_ID} title={gt`Rules`}>
      {feed.kind === "loading" ? <TabSkeleton /> : <FeedNotice feed={feed} />}
    </SettingsSection>
  );
}
