import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChiefError } from "@t3tools/contracts/chief";
import type { PlanCheckState, PlanEstimate } from "@t3tools/contracts/planCheck";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { withUniqueKeys } from "~/pluginCards/cards/shared/cardFormat.logic";
import {
  agentModelFamily,
  agentModelName,
  useAgentModelCatalog,
} from "~/pluginCards/live/agentModels.logic";
import { planCheckStateAtomFamily, startPlan, stopPlan } from "~/rpc/plans";
import { useEnvironmentConnected } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatShortTimestamp, formatUpcomingTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  activeTime,
  axisTicks,
  changeRows,
  formatDollars,
  hasEstimate,
  pickedOptions,
  planBars,
  planChoices,
  type PlanBar,
  type PlanChoiceRow,
} from "./planCard.logic";

/**
 * The chat's plan as one card may see it. It lives above the estimate so a refused Start is still
 * explained after the plan it was for has been replaced.
 */
export function usePlanCard(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  matches: (state: PlanCheckState) => boolean,
) {
  const { data } = useEnvironmentQuery(
    threadId === null ? null : planCheckStateAtomFamily({ environmentId, input: { threadId } }),
  );
  const connected = useEnvironmentConnected(environmentId);
  const [last, setLast] = useState<PlanCheckState | null>(null);
  if (data !== null && data !== last) setLast(data);
  const state = data ?? (connected ? null : last);
  const start = useAtomCommand(startPlan, { reportFailure: false });
  const stop = useAtomCommand(stopPlan, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<"changed" | "start" | "stop" | null>(null);

  const press = async (
    kind: "start" | "stop",
    pressed: PlanCheckState,
    choices: PlanCheckState["start"]["choices"],
  ) => {
    setPending(true);
    setProblem(null);
    const target = { threadId: pressed.threadId, planKey: pressed.planKey };
    const result = await (kind === "start"
      ? start({ environmentId, input: { ...target, choices } })
      : stop({ environmentId, input: target }));
    setPending(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setProblem(isChiefError(error) && error.reason === "plan-changed" ? "changed" : kind);
  };

  const tied = state !== null && hasEstimate(state.estimate) && matches(state) ? state : null;
  return {
    tied,
    /** After a refused Start, the plan that took this card's place: to read, not to start. */
    replacement: tied === null && problem === "changed" ? state : null,
    shown: tied !== null || problem === "changed",
    pending,
    problem,
    press,
  };
}

const isChiefError = Schema.is(ChiefError);
const rowClass = "grid items-center gap-x-4 gap-y-1 sm:grid-cols-[10rem_minmax(0,1fr)]";
const statusClass = "flex min-h-8 items-center gap-2 text-sm text-muted-foreground";

function useActiveTime() {
  const gt = useGT();
  const locale = useFormattingLocale();
  return (minutes: number) => {
    const { unit, count } = activeTime(minutes);
    const value = count.toLocaleString(locale);
    return unit === "h" ? gt`${{ value }} h` : gt`${{ value }} min`;
  };
}

function Dot() {
  return <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />;
}

function Mark({ label, end }: { label: string; end: boolean }) {
  return (
    <span
      className={cn(
        "absolute inset-y-0 flex items-center gap-1.5 text-xs text-foreground/90",
        end ? "end-0 flex-row-reverse" : "start-0",
      )}
    >
      <Dot />
      {label}
    </span>
  );
}

function Timeline({
  environmentId,
  bars,
  moments,
}: {
  environmentId: EnvironmentId;
  bars: ReadonlyArray<PlanBar>;
  moments: ReadonlyArray<{ key: string; text: string; atMinute: number }>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const time = useActiveTime();
  const catalog = useAgentModelCatalog(environmentId);
  const total = Math.max(1, ...bars.map((bar) => bar.to));
  const at = (minute: number) => Math.min(100, (minute / total) * 100);
  const labels = bars.map((bar) =>
    bar.models.map((model) => ({
      family: agentModelFamily(model, catalog, messages),
      name: agentModelName(model, catalog, messages),
    })),
  );
  // Two versions of one family would read as one model, so those keep their versions.
  const label = ({ family, name }: { family: string; name: string }) =>
    labels.flat().some((other) => other.family === family && other.name !== name) ? name : family;
  return (
    <div className="flex flex-col gap-3.5 sm:gap-1.5">
      {bars.map((bar, index) => {
        const models = [...new Set(labels[index]!.map(label))].join(", ");
        return (
          <div key={bar.key} data-slot="plan-bar" className={rowClass}>
            <span className="flex min-w-0 items-baseline justify-between gap-2 text-sm text-foreground/90">
              <span dir="auto" className="min-w-0 wrap-anywhere">
                {bar.name}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground sm:hidden">{models}</span>
            </span>
            <span className="relative h-2 sm:h-6">
              <span
                className="absolute inset-y-0 flex min-w-1 items-center rounded-full bg-foreground/10 text-xs text-muted-foreground max-sm:bg-foreground/20 sm:rounded-md"
                style={{
                  insetInlineStart: `${at(bar.from)}%`,
                  width: `${at(bar.to) - at(bar.from)}%`,
                }}
              >
                <span className="truncate px-2 max-sm:hidden">{models}</span>
              </span>
            </span>
          </div>
        );
      })}
      <div className={rowClass}>
        <span className="text-sm text-foreground/90">
          {gt({ context: "row of the moments a plan needs the person" })`You`}
        </span>
        <span className="relative h-6">
          <Mark label={gt({ context: "noun, the moment a plan begins" })`Start`} end={false} />
          {moments.map((moment) => (
            <span
              key={moment.key}
              role="img"
              aria-label={moment.text}
              className="absolute top-2 flex -translate-x-1/2 rtl:translate-x-1/2"
              style={{ insetInlineStart: `${at(moment.atMinute)}%` }}
            >
              <Dot />
            </span>
          ))}
          <Mark label={gt`Try it`} end />
        </span>
      </div>
      <div className={rowClass} aria-hidden>
        <span className="max-sm:hidden" />
        <span className="relative h-4 border-t border-border text-xs text-muted-foreground tabular-nums">
          {axisTicks(total).map((minute) => (
            <span
              key={minute}
              className={cn(
                "absolute top-0.5 whitespace-nowrap",
                minute > 0 &&
                  (at(minute) > 90
                    ? "-translate-x-full rtl:translate-x-full"
                    : "-translate-x-1/2 rtl:translate-x-1/2"),
              )}
              style={{ insetInlineStart: `${at(minute)}%` }}
            >
              {minute === 0 ? gt`Now` : time(minute)}
            </span>
          ))}
        </span>
      </div>
    </div>
  );
}

function CheckedRow({ check }: { check: NonNullable<PlanEstimate["check"]> }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const time = useActiveTime();
  const [open, setOpen] = useState(false);
  const rows = changeRows(check.items);
  const before = {
    time: time(check.before.likelyMinutes),
    cost: formatDollars(check.before.dollarsLikely, locale),
  };
  const summary = rows.some((row) => row.applied)
    ? gt`was ${{ time: before.time }}, ${{ cost: before.cost }}`
    : gt`Nothing to change`;
  const saving = (minutes: number | null, dollars: number | null) => {
    const amounts = [
      { saved: minutes, text: minutes === null ? "" : time(Math.abs(minutes)) },
      { saved: dollars, text: dollars === null ? "" : formatDollars(Math.abs(dollars), locale) },
    ];
    const join = (texts: string[]) =>
      texts.length === 2 ? gt`${{ time: texts[0]! }} and ${{ cost: texts[1]! }}` : texts[0]!;
    const less = amounts.filter((entry) => (entry.saved ?? 0) > 0).map((entry) => entry.text);
    const more = amounts.filter((entry) => (entry.saved ?? 0) < 0).map((entry) => entry.text);
    return [
      less.length > 0 ? gt`about ${{ amount: join(less) }} less` : null,
      more.length > 0 ? gt`about ${{ amount: join(more) }} more` : null,
    ]
      .filter((text) => text !== null)
      .join(", ");
  };
  const label = (
    <>
      <CheckIcon aria-hidden className="size-4 text-muted-foreground" />
      <span className="min-w-0 flex-1 text-start font-normal text-foreground/90 sm:truncate">
        {gt`Checked for time and cost`}
      </span>
      <span className="text-xs font-normal text-muted-foreground tabular-nums">{summary}</span>
    </>
  );
  if (rows.length === 0) return <div className={statusClass}>{label}</div>;
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        render={
          <Button
            variant="ghost"
            size="sm-multiline"
            className="-mx-2.5 w-[calc(100%+1.25rem)] justify-start pointer-coarse:min-h-11"
          />
        }
      >
        {label}
        <ChevronDownIcon aria-hidden className={cn("size-3.5", !open && "-rotate-90")} />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ul className="flex flex-col gap-1 py-1 ps-6">
          {withUniqueKeys(rows, (row) => row.text).map(({ key, item: row }) => (
            <li key={key} className="flex min-h-7 items-start gap-4 text-sm text-muted-foreground">
              <span dir="auto" className="min-w-0 flex-1 wrap-anywhere">
                {row.text}
                {row.why === null ? null : <span className="block text-xs">{row.why}</span>}
              </span>
              <span className="shrink-0 tabular-nums">
                {row.applied
                  ? saving(row.minutes, row.dollars)
                  : gt({ context: "a suggested change that was not made" })`Kept`}
              </span>
            </li>
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function Choice({
  choice,
  picked,
  disabled,
  onPick,
}: {
  choice: PlanChoiceRow;
  picked: string | undefined;
  disabled: boolean;
  onPick: (option: string) => void;
}) {
  const gt = useGT();
  const current = choice.options.find((option) => option.key === picked);
  const [first, second] = choice.options;
  if (choice.suggested !== null && choice.options.length === 2 && first && second) {
    const yes = choice.options.find((option) => option.label.toLowerCase() === "yes");
    const on = yes ?? choice.options.find((option) => option.key === choice.suggested)!;
    const off = on === first ? second : first;
    return (
      <label className="flex min-h-7 cursor-pointer items-center gap-2.5 pointer-coarse:min-h-11">
        <Switch
          checked={picked === on.key}
          disabled={disabled}
          onCheckedChange={(checked) => onPick(checked ? on.key : off.key)}
        />
        <span dir="auto" className="min-w-0 wrap-anywhere">
          {choice.text}
        </span>
        {yes && off.label.toLowerCase() === "no" ? null : (
          <span className="text-muted-foreground">{current?.label}</span>
        )}
      </label>
    );
  }
  return (
    <div className="flex min-h-7 flex-wrap items-center gap-2.5">
      <span dir="auto" className="min-w-0 wrap-anywhere">
        {choice.text}
      </span>
      {choice.options.length === 0 ? (
        <span className="text-muted-foreground">{gt`Not decided`}</span>
      ) : (
        <Select
          value={picked ?? null}
          disabled={disabled}
          onValueChange={(value) => {
            if (value !== null) onPick(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={choice.text} className="w-auto">
            <SelectValue>{current?.label ?? gt`Choose`}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {choice.options.map((option) => (
              <SelectItem key={option.key} value={option.key}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
    </div>
  );
}

/** The body of a plan card whose chat has a plan state: the estimate, the check and Start. */
export function PlanEstimateCard({
  environmentId,
  plan,
}: {
  environmentId: EnvironmentId;
  plan: ReturnType<typeof usePlanCard>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((client) => client.timestampFormat);
  const now = useNowMinute();
  const time = useActiveTime();
  const connected = useEnvironmentConnected(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [picks, setPicks] = useState<ReadonlyMap<string, string>>(new Map());
  const { tied, pending, problem } = plan;

  const alert = (text: string) => (
    <p role="alert" className="flex items-center gap-2 pt-2 text-sm text-foreground/90">
      <TriangleAlertIcon aria-hidden className="size-4 shrink-0" />
      {text}
    </p>
  );
  const state = tied ?? plan.replacement;
  const estimate = state?.estimate ?? null;
  if (state === null || estimate === null) {
    return problem === "changed" ? alert(gt`The plan changed. Look again before starting.`) : null;
  }

  const checking = state.check.state === "running";
  const phase = state.start.state;
  const needs = estimate.needs ?? [];
  const bars = planBars(estimate);
  const choices = planChoices(needs);
  const locked = phase === "held" || phase === "started";
  // A pick answers one question of one revision; a changed one has to be answered again.
  const question = ({ key, text, options }: PlanChoiceRow) =>
    JSON.stringify([state.planKey, key, text, options]);
  const { picked, send, undecided } = pickedOptions(
    choices,
    new Map(
      choices.flatMap((choice) => {
        const pick = picks.get(question(choice));
        return pick === undefined ? [] : [[choice.key, pick] as const];
      }),
    ),
    locked ? state.start.choices : [],
  );
  const tasks = needs.filter((need) => need.kind === "do");
  const blocked = !connected || !canOperate || pending;

  const stamp = (at: string) =>
    formatUpcomingTimestamp(at, timestampFormat, Date.parse(now), undefined, messages);
  const finish = estimate.finish;
  const from = finish ? stamp(finish.likelyAt) : "";
  const clock = (at: string) => formatShortTimestamp(at, timestampFormat, locale);
  let range = from;
  if (finish) {
    const sameDay =
      new Date(finish.likelyAt).toDateString() === new Date(finish.lateAt).toDateString();
    if (!sameDay) range = `${from} – ${stamp(finish.lateAt)}`;
    else if (clock(finish.likelyAt) !== clock(finish.lateAt)) {
      range = `${from} – ${clock(finish.lateAt)}`;
    }
  }
  const figures = [
    estimate.likelyMinutes == null ? null : time(estimate.likelyMinutes),
    estimate.dollars == null ? null : formatDollars(estimate.dollars.likely, locale),
  ].filter((figure) => figure !== null);
  const headed = range !== "" || figures.length > 0;
  const wholePlan = (estimate.parts?.length ?? 0) > 1;
  const press = (kind: "start" | "stop") => void plan.press(kind, state, send);

  let checkRow: ReactNode = null;
  if (checking) {
    checkRow = (
      <p role="status" className={statusClass}>
        {gt`Checking time and cost`}
      </p>
    );
  } else if (state.check.state === "failed") {
    checkRow = (
      <p role="status" className={statusClass}>
        <TriangleAlertIcon aria-hidden className="size-4" />
        {gt`Check failed`}
      </p>
    );
  } else if (state.check.state === "checked" && estimate.check) {
    checkRow = <CheckedRow check={estimate.check} />;
  }

  const stopButton = (
    <Button size="sm" variant="ghost-muted" disabled={blocked} onClick={() => press("stop")}>
      {gt({ context: "verb, stop a plan" })`Stop`}
    </Button>
  );
  const changed = problem === "changed" || (state.stale && phase === "idle");

  return (
    <div>
      {wholePlan || tied === null ? (
        <p dir="auto" className="pb-2 text-sm font-medium wrap-anywhere text-foreground">
          {wholePlan ? gt`Whole plan: ${{ title: state.title }}` : state.title}
        </p>
      ) : null}
      {headed ? (
        <div
          data-slot="plan-figures"
          className={cn("pb-4 tabular-nums", checking && "text-muted-foreground")}
        >
          {range === "" ? null : <p className="text-sm">{gt`Finishes ${{ range }}`}</p>}
          {figures.length === 0 ? null : (
            <p className="flex items-baseline gap-x-2 text-xl font-semibold">
              {figures.map((figure, index) => (
                <Fragment key={figure}>
                  {index === 0 ? null : (
                    <span aria-hidden className="font-normal text-muted-foreground/50">
                      ·
                    </span>
                  )}
                  <span>{figure}</span>
                </Fragment>
              ))}
            </p>
          )}
        </div>
      ) : null}
      {bars.length === 0 ? null : (
        <Timeline
          environmentId={environmentId}
          bars={bars}
          moments={tasks.flatMap((need) =>
            need.atMinute === null
              ? []
              : [{ key: need.key, text: need.text, atMinute: need.atMinute }],
          )}
        />
      )}
      {tasks.length === 0 ? null : (
        <ul className="flex flex-col gap-1.5 pt-3">
          {tasks.map((need) => (
            <li key={need.key} className={cn(rowClass, "items-baseline text-sm")}>
              <span className="text-xs text-muted-foreground tabular-nums">
                {need.atMinute === null
                  ? null
                  : need.atMinute === 0
                    ? gt`At the start`
                    : gt`After ${{ time: time(need.atMinute) }}`}
              </span>
              <span className="flex min-w-0 items-baseline gap-1.5 text-foreground/90">
                <Dot />
                <span dir="auto" className="min-w-0 wrap-anywhere">
                  {need.text}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {checkRow === null ? null : (
        <div className="mt-4 border-t border-border/60 pt-2">{checkRow}</div>
      )}
      {tied === null ? null : (
        <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-border/60 pt-4 text-sm text-foreground/90">
          {choices.length === 0 ? null : (
            <div className="flex min-w-0 flex-col items-start gap-2">
              {choices.map((choice) => (
                <Choice
                  key={choice.key}
                  choice={choice}
                  picked={picked.get(choice.key)}
                  disabled={locked}
                  onPick={(option) => setPicks((old) => new Map(old).set(question(choice), option))}
                />
              ))}
            </div>
          )}
          <span className="ms-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
            {connected ? null : <span className="text-muted-foreground">{gt`Offline`}</span>}
            {phase === "started" ? (
              <>
                {stopButton}
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  <CheckIcon aria-hidden className="size-4" />
                  {gt({ context: "status of a plan" })`Started`}
                </span>
              </>
            ) : phase === "held" ? (
              <>
                <span className="text-muted-foreground">
                  {checking ? gt`Starts after the check` : gt`Starting`}
                </span>
                {stopButton}
              </>
            ) : (
              <>
                {phase === "stopped" ? (
                  <span className="text-muted-foreground">
                    {gt({ context: "status of a plan" })`Stopped`}
                  </span>
                ) : null}
                <Button
                  size="sm"
                  disabled={blocked || undecided.length > 0}
                  onClick={() => press("start")}
                >
                  {gt({ context: "verb, start a plan" })`Start`}
                </Button>
              </>
            )}
          </span>
        </div>
      )}
      {changed || problem !== null
        ? alert(
            changed
              ? gt`The plan changed. Look again before starting.`
              : problem === "stop"
                ? gt`Could not stop`
                : gt`Could not start`,
          )
        : null}
    </div>
  );
}
