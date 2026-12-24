import {
  AuthOrchestrationOperateScope,
  type CallSummary,
  type CoordinatorCall,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  ChartGanttIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  HistoryIcon,
  KeyRoundIcon,
  ListChecksIcon,
  PauseIcon,
  Undo2Icon,
  type LucideIcon,
} from "lucide-react";
import { useId, type ReactNode } from "react";
import { usePrimarySettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { useEnvironmentScopeDenied } from "../../state/session";
import { ScrollArea } from "../ui/scroll-area";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../ui/collapsible";
import { CoordinatorCallCard, DecisionNotice, useCallDecision } from "./CoordinatorCallCard";
import { ReconnectingGate } from "./CoordinatorRulesTab";
import { CoordinatorThreadRow } from "./CoordinatorThreadRow";
import { groupDesk, type DeskRow } from "./coordinatorDesk.logic";
import { CoordinatorReadOnlyProvider, useCoordinatorReadOnly } from "./coordinatorReadOnly";
import { CALL_STATUS_LABELS, showFact, type SettledFeed } from "./coordinatorView.logic";
import { UnknownSince } from "./UnknownSince";
import { useCoordinatorNow } from "./useCoordinator";

function Group({
  label,
  count,
  icon: Icon,
  attention,
  children,
}: {
  label: string;
  count: number;
  icon?: LucideIcon;
  attention?: boolean;
  children: ReactNode;
}) {
  if (!count) return null;
  const heading = (
    <>
      {attention ? <span aria-hidden className="size-1.5 rounded-full bg-warning" /> : null}
      <span>{label}</span>
      <span className="font-normal tabular-nums">{count}</span>
    </>
  );
  return Icon ? (
    <Collapsible>
      <h3>
        <CollapsibleTrigger
          render={
            <Button size="compact" variant="ghost-muted" className="group w-full justify-start" />
          }
        >
          <Icon aria-hidden />
          {heading}
          <ChevronRightIcon aria-hidden className="ms-auto group-data-panel-open:rotate-90" />
        </CollapsibleTrigger>
      </h3>
      <CollapsiblePanel>{children}</CollapsiblePanel>
    </Collapsible>
  ) : (
    <section>
      <h3 className="flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium text-muted-foreground">
        {heading}
      </h3>
      {children}
    </section>
  );
}

function ReviewedRow({
  environmentId,
  summary,
  feed,
  now,
}: {
  environmentId: EnvironmentId;
  summary: CallSummary;
  feed: SettledFeed;
  now: Date;
}) {
  const gt = useGT();
  const m = useMessages();
  const detailsId = useId();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { send, pending, outcome } = useCallDecision(
    environmentId,
    summary.id,
    feed.snapshot.generatedAt,
  );
  const readOnly = useCoordinatorReadOnly();
  const reconnecting = feed.kind === "lost";
  const disabled = pending || reconnecting || readOnly || outcome?.kind === "decided";
  const time = formatDayAwareTimestamp(summary.at, timestampFormat, now.getTime(), undefined, m);
  const action = m(CALL_STATUS_LABELS[summary.status]);
  const today = new Date(summary.at).toDateString() === now.toDateString();
  const superseded = summary.status === "superseded";

  return (
    <div data-reviewed-call={summary.id} className="rounded-lg px-2.5 py-1.5 hover:bg-foreground/5">
      <div className="flex items-center gap-2">
        <div id={detailsId} className="min-w-0 flex-1">
          <p className="wrap-anywhere text-sm text-foreground/85">{summary.question}</p>
          <p className="text-xs text-muted-foreground tabular-nums">{gt`${{ action }} at ${{ time }}`}</p>
          {superseded && summary.note !== undefined ? (
            <p className="wrap-anywhere text-xs text-muted-foreground">{summary.note}</p>
          ) : null}
        </div>
        {today && !superseded ? (
          <ReconnectingGate lost={reconnecting}>
            <Button
              size="compact"
              variant="ghost"
              aria-describedby={detailsId}
              disabled={disabled || outcome?.kind === "unconfirmed"}
              onClick={() => void send({ action: "undo" })}
            >
              {gt`Undo`}
            </Button>
          </ReconnectingGate>
        ) : null}
      </div>
      <DecisionNotice outcome={outcome} disabled={disabled || !today} onRetry={send} />
    </div>
  );
}

function Spend({ feed, now }: { feed: SettledFeed; now: Date }) {
  const gt = useGT();
  const locale = useLocale();
  const spend = showFact(feed.snapshot.spend, feed, now);
  if (spend.kind === "unknown") return <UnknownSince {...spend} />;
  const { usd, dailyBudgetUsd } = spend.value;
  const budget = feed.snapshot.profile?.dailyBudgetUsd ?? dailyBudgetUsd;
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
  const label = gt`${{ spent: dollars.format(usd) }} of ${{ budget: dollars.format(budget) }}`;
  const value = Math.min(budget, Math.max(0, usd));
  return (
    <>
      {budget > 0 ? (
        <span
          role="meter"
          aria-label={gt`Today's spend`}
          aria-valuemin={0}
          aria-valuemax={budget}
          aria-valuenow={value}
          aria-valuetext={label}
          className="h-1 flex-1 overflow-hidden rounded-xs bg-foreground/12"
        >
          <span
            className={usd > budget ? "block h-full bg-warning" : "block h-full bg-foreground/55"}
            style={{ width: `${(value / budget) * 100}%` }}
          />
        </span>
      ) : null}
      <span className="tabular-nums">{label}</span>
    </>
  );
}

export function CoordinatorDesk({
  environmentId,
  feed,
}: {
  environmentId: EnvironmentId;
  feed: SettledFeed;
}) {
  const gt = useGT();
  const now = useCoordinatorNow(environmentId);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const readOnly = useCoordinatorReadOnly();
  const groups = groupDesk(feed.snapshot, now);
  const { lineage, needsYou, decided, shipping, building, parked, done, reviewed } = groups;
  const callCard = (call: CoordinatorCall) => (
    <CoordinatorCallCard
      key={call.id}
      environmentId={environmentId}
      call={call}
      group={call.status === "waits-for-you" ? "waits" : "review"}
      snapshotAt={feed.snapshot.generatedAt}
      reconnecting={feed.kind === "lost"}
    />
  );
  const threadRow = (row: DeskRow) => (
    <CoordinatorThreadRow
      key={JSON.stringify([
        "environmentId" in row.thread ? row.thread.environmentId : environmentId,
        row.thread.threadId,
        row.pullRequest?.repository,
        row.pullRequest?.number,
      ])}
      row={row}
      environmentId={environmentId}
      feed={feed}
      now={now}
    />
  );
  return (
    <CoordinatorReadOnlyProvider value={denied || readOnly}>
      <section
        aria-label={gt`Desk`}
        className="grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)_auto]"
      >
        <ScrollArea scrollFade>
          <div className="flex flex-col gap-1 px-1.5 pt-2 pb-1">
            {[lineage, needsYou, decided, shipping, building, parked, reviewed].every(
              (group) => group.length === 0,
            ) ? (
              <p className="p-4 text-center text-sm text-muted-foreground">{gt`Nothing to coordinate`}</p>
            ) : null}
            <Group
              label={gt({ context: "thread details section: parent and child agents" })`Lineage`}
              count={lineage.length}
            >
              {lineage.map(threadRow)}
            </Group>
            <Group label={gt`Needs you`} count={needsYou.length} attention>
              {needsYou.map(callCard)}
            </Group>
            <Group label={gt`Decided for you`} count={decided.length} icon={Undo2Icon}>
              {decided.map(callCard)}
            </Group>
            <Group label={gt`Shipping`} count={shipping.length}>
              {shipping.map(threadRow)}
            </Group>
            <Group label={gt`Building`} count={building.length}>
              {building.map(threadRow)}
            </Group>
            <Group label={gt`Parked`} count={parked.length} icon={PauseIcon}>
              {parked.map(threadRow)}
            </Group>
            <Group label={gt`Done today`} count={done.length} icon={CircleCheckIcon}>
              {done.map(threadRow)}
            </Group>
            <Group label={gt`Reviewed today`} count={reviewed.length} icon={HistoryIcon}>
              {reviewed.map((summary) => (
                <ReviewedRow
                  key={summary.id}
                  environmentId={environmentId}
                  summary={summary}
                  feed={feed}
                  now={now}
                />
              ))}
            </Group>
          </div>
        </ScrollArea>
        <footer className="border-t border-border p-1.5">
          <div className="flex min-h-7 items-center gap-2 px-2.5 text-xs text-muted-foreground">
            {gt`Today`}
            <Spend feed={feed} now={now} />
          </div>
          <div className="flex flex-wrap items-center">
            <Button
              size="compact"
              variant="ghost"
              render={<Link to="/settings/coordinators" search={{ environment: environmentId }} />}
            >
              <ListChecksIcon />
              {gt`Rules`}
            </Button>
            <Button
              size="compact"
              variant="ghost"
              render={
                <Link
                  to="/settings/coordinators"
                  search={{ environment: environmentId }}
                  hash="coordinator-permissions"
                  hashScrollIntoView={false}
                />
              }
            >
              <KeyRoundIcon />
              {gt`Permissions`}
            </Button>
            <Button
              size="compact"
              variant="ghost"
              className="ms-auto"
              render={<Link to="/coordinator/board" search={{ environment: environmentId }} />}
            >
              <ChartGanttIcon />
              {gt`Board`}
            </Button>
          </div>
        </footer>
      </section>
    </CoordinatorReadOnlyProvider>
  );
}
