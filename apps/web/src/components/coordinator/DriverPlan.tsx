import type { CoordinatorThreadRecord } from "@t3tools/contracts/coordinator";
import { useGT, useLocale, useMessages } from "gt-react";

import { LeftBar } from "../chief/LeftBar";
import type { Driver, PlanMeasure } from "./coordinatorDesk.logic";
import { runStageLabel, showFact, shownWaitLabel, type SettledFeed } from "./coordinatorView.logic";
import { UnknownSince } from "./UnknownSince";

export function useDriverAmounts() {
  const gt = useGT();
  const locale = useLocale();
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const currency = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
  return {
    time: (minutes: number) => {
      if (minutes < 60) return gt`${{ minutes: Math.round(minutes) }} min`;
      const hours = Math.round(minutes / 6) / 10;
      return hours === 1 ? gt`1 hr` : gt`${{ hours: number.format(hours) }} hrs`;
    },
    dollars: (usd: number) => currency.format(usd),
  };
}

function NowLine({
  record,
  feed,
  now,
}: {
  record: CoordinatorThreadRecord;
  feed: SettledFeed;
  now: Date;
}) {
  const gt = useGT();
  const m = useMessages();
  // A lost server's last values stay, under the heading that says when they were read.
  const read: typeof showFact = (fact, ...rest) =>
    feed.kind === "lost"
      ? { kind: "known", value: fact.value!, observedAt: fact.observedAt }
      : showFact(fact, ...rest);
  // A null means no blocker, also past the report's time limit. A silent source also sends null, but
  // cannot clear a wait.
  const { value: on, budgetSeconds } = record.waitingOn;
  const wait = read(
    { ...record.waitingOn, value: { on }, budgetSeconds: on === null ? null : budgetSeconds },
    feed,
    now,
  );
  if (wait.kind === "unknown") return <UnknownSince {...wait} />;
  if (wait.value.on) {
    const label = shownWaitLabel(wait.value.on.label);
    return label === null ? gt`Needs you` : gt`waits on ${{ label }}`;
  }
  const status = read(record.status, feed, now);
  // A thread that never reports a status still has a stage to show.
  if (status.kind === "known" && status.value?.update) return status.value.update;
  const stage = read(record.stage, feed, now);
  if (stage.kind === "unknown") return <UnknownSince {...stage} />;
  if (stage.value === null) return null;
  return stage.value.step ?? m(runStageLabel(record, stage.value.stage));
}

function Measure({
  label,
  measure,
  workLeft,
  say,
}: {
  label: string;
  measure: PlanMeasure;
  workLeft: number;
  say: (amount: number) => string;
}) {
  const gt = useGT();
  const amount = say(Math.max(0, measure.planned - measure.used));
  const planned = say(measure.planned);
  return (
    <LeftBar
      label={label}
      left={measure.left * 100}
      mark={workLeft * 100}
      value={gt`${{ amount }} left`}
      note={gt`plan ${{ planned }}`}
      {...(measure.over > 0 ? { over: gt`${{ amount: say(measure.over) }} over` } : {})}
    />
  );
}

export function DriverPlan({
  driver,
  feed,
  now,
}: {
  driver: Driver;
  feed: SettledFeed;
  now: Date;
}) {
  const gt = useGT();
  const say = useDriverAmounts();
  const { budget, record, remote, ranMinutes, spentUsd } = driver;
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      <p data-driver-now="" className="px-2 wrap-anywhere">
        {record ? (
          <NowLine record={record} feed={feed} now={now} />
        ) : (
          (remote?.question ?? remote?.waitingOn ?? remote?.environmentLabel)
        )}
      </p>
      {budget?.time ? (
        <Measure label={gt`Time`} measure={budget.time} workLeft={budget.workLeft} say={say.time} />
      ) : ranMinutes === null ? null : (
        <p className="px-2">{gt`Running for ${{ duration: say.time(ranMinutes) }}`}</p>
      )}
      {budget?.cost ? (
        <Measure
          label={gt`Cost`}
          measure={budget.cost}
          workLeft={budget.workLeft}
          say={say.dollars}
        />
      ) : spentUsd === null ? null : (
        <p className="px-2 tabular-nums">{gt`${{ amount: say.dollars(spentUsd) }} spent`}</p>
      )}
    </div>
  );
}
