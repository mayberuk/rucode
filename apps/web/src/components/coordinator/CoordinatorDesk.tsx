import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CallSummary, CoordinatorCall } from "@t3tools/contracts/coordinator";
import { Link } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import { ChevronRightIcon, SettingsIcon } from "lucide-react";
import { useId, useState } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp, formatShortTimestamp } from "~/timestampFormat";
import { overseeThread } from "../../rpc/coordinator";
import { useEnvironmentScopeDenied } from "../../state/session";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { useChiefOn } from "../chief/useChief";
import { THREAD_DETAILS_PANEL_META_ACTION_CLASS } from "../chat/threadDetailsPanelStyles";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ScrollArea } from "../ui/scroll-area";
import {
  CoordinatorCallCard,
  DecisionNotice,
  ReconnectingGate,
  useCallDecision,
} from "./CoordinatorCallCard";
import { CoordinatorThreadRow, useThreadMove } from "./CoordinatorThreadRow";
import { deskDrivers, todaysSpend } from "./coordinatorDesk.logic";
import { CoordinatorReadOnlyProvider, useCoordinatorReadOnly } from "./coordinatorReadOnly";
import { CALL_STATUS_LABELS, type SettledFeed } from "./coordinatorView.logic";
import { UnknownSince } from "./UnknownSince";
import { useCoordinatorNow } from "./useCoordinator";

function useDollars() {
  const locale = useLocale();
  const format = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
  return (usd: number) => format.format(usd);
}

function SettledRow({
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
  // A logged or superseded call was never decided on, so there is nothing to take back.
  const undoable = today && summary.status !== "superseded" && summary.status !== "logged";

  return (
    <div data-reviewed-call={summary.id} className="rounded-lg px-2.5 py-1.5">
      <div className="flex items-start gap-2">
        <div id={detailsId} className="min-w-0 flex-1">
          <p className="wrap-anywhere text-sm leading-4.5 text-foreground/90">{summary.question}</p>
          <p className="text-xs text-muted-foreground tabular-nums">
            {summary.status === "logged" ? time : gt`${{ action }} at ${{ time }}`}
          </p>
          {summary.status === "superseded" && summary.note !== undefined ? (
            <p className="wrap-anywhere text-xs text-muted-foreground">{summary.note}</p>
          ) : null}
        </div>
        {undoable ? (
          <ReconnectingGate lost={reconnecting}>
            <Button
              size="xs"
              variant="ghost-muted"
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

interface Moved {
  readonly threadId: ThreadId;
  readonly name: string;
  readonly releasedLinkCreatedAt: string;
}

function MovedRow({
  environmentId,
  moved,
  snapshotAt,
  disabled,
  onBack,
}: {
  environmentId: EnvironmentId;
  moved: Moved;
  snapshotAt: string;
  disabled: boolean;
  onBack: () => void;
}) {
  const gt = useGT();
  const undo = useThreadMove(overseeThread, environmentId, moved.threadId, snapshotAt, onBack);
  return (
    <div data-moved-driver={moved.threadId} className="px-2.5 py-1.5">
      <div className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm leading-4.5 font-medium text-foreground/90">
            {moved.name}
          </p>
          <p className="text-xs text-muted-foreground">{gt`In your chats, still working`}</p>
        </div>
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={disabled || undo.state.kind === "pending"}
          onClick={undo.run}
        >
          {gt`Undo`}
        </Button>
      </div>
      {undo.state.kind === "failed" ? (
        <p role="alert" className="text-xs text-error-foreground">
          {undo.state.detail}
        </p>
      ) : undo.state.kind === "unconfirmed" ? (
        <p className="text-xs text-warning-foreground">
          {gt({ context: "a request whose result never arrived" })`Not confirmed`}
        </p>
      ) : null}
    </div>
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
  const dollars = useDollars();
  const clock = useCoordinatorNow(environmentId);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const readOnly = useCoordinatorReadOnly() || denied;
  const chiefOn = useChiefOn();
  const [moved, setMoved] = useState<ReadonlyArray<Moved>>([]);
  const { snapshot } = feed;
  // A newer link means the thread was coordinated again, whatever became of Undo's reply.
  const back = (entry: Moved) =>
    snapshot.threads.some(
      ({ link }) =>
        link.threadId === entry.threadId && link.createdAt !== entry.releasedLinkCreatedAt,
    );
  if (moved.some(back)) setMoved(moved.filter((entry) => !back(entry)));
  const lost = feed.kind === "lost";
  // A lost server's drivers stay as they were last read.
  const now = lost ? new Date(snapshot.generatedAt) : clock;
  const drivers = deskDrivers(environmentId, snapshot, now.toISOString()).filter(
    (driver) =>
      driver.environmentId !== environmentId ||
      moved.every((entry) => entry.threadId !== driver.threadId),
  );
  // Only a question forwarded to a Chief that is on leaves this panel.
  const questions = snapshot.calls.open.filter(
    (call) => call.status === "waits-for-you" && !(chiefOn && call.waitsForChief === true),
  );
  const toReview = snapshot.calls.open.filter((call) => call.status === "to-review");
  const settled = [...snapshot.calls.reviewedToday, ...snapshot.calls.implementationToday].sort(
    (a, b) => Date.parse(b.at) - Date.parse(a.at),
  );
  const spend = todaysSpend(feed, clock);
  const callCard = (call: CoordinatorCall, group: "waits" | "review") => (
    <CoordinatorCallCard
      key={call.id}
      environmentId={environmentId}
      call={call}
      group={group}
      snapshotAt={snapshot.generatedAt}
      reconnecting={lost}
    />
  );
  return (
    <CoordinatorReadOnlyProvider value={readOnly}>
      <section aria-label={gt`Desk`} className="flex min-h-0 min-w-0 flex-col">
        <ScrollArea scrollFade>
          {questions.length === 0 ? null : (
            <ThreadDetailsSection
              headingId="coordinator-question"
              title={gt`Needs you`}
              showHeading={false}
            >
              <div>{questions.map((call) => callCard(call, "waits"))}</div>
            </ThreadDetailsSection>
          )}
          <ThreadDetailsSection
            headingId="coordinator-drivers"
            title={
              lost
                ? gt`Drivers at ${{ time: formatShortTimestamp(snapshot.generatedAt, timestampFormat) }}`
                : gt`Drivers`
            }
          >
            <div className="flex flex-col">
              {drivers.length === 0 && moved.length === 0 ? (
                <p className="px-2.5 py-1.5 text-sm text-muted-foreground">{gt`No drivers`}</p>
              ) : null}
              {drivers.map((driver) => (
                <CoordinatorThreadRow
                  key={driver.key}
                  driver={driver}
                  environmentId={environmentId}
                  feed={feed}
                  now={now}
                  runState={snapshot.runState}
                  onReleased={() =>
                    setMoved((entries) => [
                      ...entries,
                      {
                        threadId: driver.threadId,
                        name: driver.name,
                        releasedLinkCreatedAt: driver.record!.link.createdAt,
                      },
                    ])
                  }
                />
              ))}
              {moved.map((entry) => (
                <MovedRow
                  key={entry.threadId}
                  environmentId={environmentId}
                  moved={entry}
                  snapshotAt={snapshot.generatedAt}
                  disabled={lost || readOnly}
                  onBack={() =>
                    setMoved((entries) =>
                      entries.filter((other) => other.threadId !== entry.threadId),
                    )
                  }
                />
              ))}
            </div>
          </ThreadDetailsSection>
          <ThreadDetailsSection
            headingId="coordinator-done"
            title={gt`Done without asking`}
            showHeading={false}
          >
            <Collapsible>
              <CollapsibleTrigger
                render={<Button size="sm" variant="ghost" className="group w-full justify-start" />}
              >
                <span className="min-w-0 flex-1 truncate text-start">{gt`Done without asking`}</span>
                <span className="text-xs font-normal text-muted-foreground tabular-nums">
                  {toReview.length + settled.length}
                </span>
                <ChevronRightIcon aria-hidden className="group-data-panel-open:rotate-90" />
              </CollapsibleTrigger>
              <CollapsiblePanel>
                {toReview.map((call) => callCard(call, "review"))}
                {settled.map((summary) => (
                  <SettledRow
                    key={summary.id}
                    environmentId={environmentId}
                    summary={summary}
                    feed={feed}
                    now={clock}
                  />
                ))}
              </CollapsiblePanel>
            </Collapsible>
          </ThreadDetailsSection>
          <ThreadDetailsSection headingId="coordinator-today" title={gt`Today`} showHeading={false}>
            <div className="flex min-h-8 items-center gap-2 ps-2.5 pe-1 text-sm text-foreground/80">
              <span data-today-spend="" className="min-w-0 flex-1 truncate tabular-nums">
                {spend.kind === "unknown" ? (
                  <UnknownSince since={spend.since} source={spend.source} />
                ) : (
                  gt`${{ spent: dollars(spend.usd) }} of ${{ budget: dollars(spend.budgetUsd) }} today`
                )}
              </span>
              <Button
                size="compact"
                variant="ghost"
                className={THREAD_DETAILS_PANEL_META_ACTION_CLASS}
                render={
                  <Link to="/settings/coordinators" search={{ environment: environmentId }} />
                }
              >
                <SettingsIcon />
                {gt`Settings`}
              </Button>
            </div>
          </ThreadDetailsSection>
        </ScrollArea>
      </section>
    </CoordinatorReadOnlyProvider>
  );
}
