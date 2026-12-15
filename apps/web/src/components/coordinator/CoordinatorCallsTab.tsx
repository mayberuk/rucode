import type {
  CallSummary,
  CoordinatorCall,
  CoordinatorSnapshot,
  EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon, CircleCheckIcon, ListChecksIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { CALL_STATUS_LABELS } from "./coordinatorView.logic";
import {
  CoordinatorCallCard,
  DecisionNotice,
  useCallDecision,
  type CallGroup,
} from "./CoordinatorCallCard";
import { ReconnectingGate } from "./CoordinatorRulesTab";
import { useCoordinatorReadOnly } from "./coordinatorReadOnly";
import { useCoordinatorFeed, useCoordinatorNow } from "./useCoordinator";

const COLLAPSE_QUERY = "(prefers-reduced-motion: reduce)";
const COLLAPSE_MS = 150;

export function callsBadge(snapshot: CoordinatorSnapshot): {
  readonly count: number;
  readonly waits: boolean;
} {
  const { waitsForYou, toReview } = snapshot.calls.counts;
  return { count: waitsForYou + toReview, waits: waitsForYou > 0 };
}

const groupOf = (call: CoordinatorCall): CallGroup =>
  call.status === "waits-for-you" ? "waits" : "review";

interface Leaving {
  readonly call: CoordinatorCall;
  readonly index: number;
}

function withLeaving(
  open: ReadonlyArray<CoordinatorCall>,
  leaving: ReadonlyMap<string, Leaving>,
  group: CallGroup,
): ReadonlyArray<{ readonly call: CoordinatorCall; readonly leaving: boolean }> {
  const shown = open
    .filter((call) => groupOf(call) === group)
    .map((call) => ({ call, leaving: false }));
  const gone = [...leaving.values()]
    .filter((entry) => groupOf(entry.call) === group)
    .toSorted((a, b) => a.index - b.index);
  for (const entry of gone) {
    shown.splice(Math.min(entry.index, shown.length), 0, { call: entry.call, leaving: true });
  }
  return shown;
}

function GroupHeader({
  label,
  count,
  right,
  dot = false,
}: {
  readonly label: string;
  readonly count: number;
  readonly right?: string;
  readonly dot?: boolean;
}) {
  return (
    <div className="flex h-8 items-center gap-2 px-2.5 text-xs font-medium text-secondary-label">
      {dot && <span aria-hidden data-waits-dot="" className="size-1.5 rounded-full bg-warning" />}
      <span>{label}</span>
      <span className="font-normal tabular-nums text-muted-foreground">{count}</span>
      {right !== undefined && (
        <span className="ms-auto text-2xs font-normal text-muted-foreground">{right}</span>
      )}
    </div>
  );
}

function CollapsibleGroup({
  label,
  count,
  right,
  children,
}: {
  readonly label: string;
  readonly count: number;
  readonly right?: string;
  readonly children: React.ReactNode;
}) {
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={<Button variant="ghost" size="sm" className="group w-full justify-start" />}
      >
        <ChevronRightIcon
          aria-hidden
          className="size-3 transition-transform group-data-panel-open:rotate-90"
        />
        <span>{label}</span>
        <span className="font-normal tabular-nums text-muted-foreground">{count}</span>
        {right !== undefined && (
          <span className="ms-auto text-2xs font-normal text-muted-foreground">{right}</span>
        )}
      </CollapsibleTrigger>
      <CollapsiblePanel>{children}</CollapsiblePanel>
    </Collapsible>
  );
}

function sameLocalDay(a: Date, b: Date) {
  return a.toDateString() === b.toDateString();
}

function ReviewedRow({
  environmentId,
  summary,
  snapshotAt,
  now,
  reconnecting,
}: {
  readonly environmentId: EnvironmentId;
  readonly summary: CallSummary;
  readonly snapshotAt: string;
  readonly now: Date;
  readonly reconnecting: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { send, pending, outcome } = useCallDecision(environmentId, summary.id, snapshotAt);
  const time = formatDayAwareTimestamp(summary.at, timestampFormat, now.getTime(), undefined, m);
  const action = m(CALL_STATUS_LABELS[summary.status]);
  const undoable = sameLocalDay(new Date(summary.at), now);
  const readOnly = useCoordinatorReadOnly();

  return (
    <div data-reviewed-call={summary.id} className="rounded-lg px-2.5 py-1.5">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 text-sm font-medium text-secondary-label">{summary.question}</p>
        {undoable && (
          <ReconnectingGate lost={reconnecting}>
            <Button
              size="xs"
              variant="ghost"
              disabled={pending || reconnecting || readOnly || outcome?.kind === "decided"}
              onClick={() => void send({ action: "undo" })}
            >
              {gt`Undo`}
            </Button>
          </ReconnectingGate>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{gt`${{ action }} at ${{ time }}`}</p>
      <DecisionNotice
        outcome={outcome}
        disabled={pending || reconnecting || readOnly}
        onRetry={send}
      />
    </div>
  );
}

function CallsSkeleton() {
  return (
    <div data-calls-loading="" className="space-y-2 p-2.5">
      {[0, 1, 2, 3].map((index) => (
        <Skeleton key={index} shape="card" className="h-24 w-full" />
      ))}
    </div>
  );
}

function CallWrap({
  callId,
  leaving,
  onGone,
  children,
}: {
  readonly callId: string;
  readonly leaving: boolean;
  readonly onGone: () => void;
  readonly children: ReactNode;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer, not transitionend: the event never fires when the transition is skipped (hidden tab, no stylesheet)
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(onGone, COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [leaving, onGone]);

  return (
    <div
      data-call-wrap={callId}
      data-leaving={leaving ? "" : undefined}
      inert={leaving}
      className="grid grid-rows-[1fr] transition-[grid-template-rows,opacity] duration-150 ease-out motion-reduce:transition-none data-leaving:grid-rows-[0fr] data-leaving:opacity-0"
    >
      {children}
    </div>
  );
}

function CallCards({
  environmentId,
  snapshot,
  reconnecting,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: CoordinatorSnapshot;
  readonly reconnecting: boolean;
}) {
  const gt = useGT();
  const now = useCoordinatorNow(environmentId);
  const { open } = snapshot.calls;
  const [seen, setSeen] = useState(open);
  const [leaving, setLeaving] = useState<ReadonlyMap<string, Leaving>>(new Map());

  // A resolved card is kept for one transition so it collapses instead of vanishing.
  if (seen !== open) {
    setSeen(open);
    const stillOpen = new Set(open.map((call) => call.id));
    const next = new Map<string, Leaving>();
    if (!window.matchMedia(COLLAPSE_QUERY).matches) {
      for (const call of seen) {
        if (stillOpen.has(call.id)) continue;
        const index = seen.filter((other) => groupOf(other) === groupOf(call)).indexOf(call);
        next.set(call.id, { call, index });
      }
    }
    setLeaving(next);
  }

  const waits = withLeaving(open, leaving, "waits");
  const review = withLeaving(open, leaving, "review");
  const openWaits = waits.filter((entry) => !entry.leaving).length;
  const openReview = review.filter((entry) => !entry.leaving).length;
  const snapshotAt = snapshot.generatedAt;
  const { reviewedToday, implementationToday } = snapshot.calls;

  const renderCards = (entries: typeof waits, group: CallGroup) =>
    entries.map(({ call, leaving: isLeaving }) => (
      <CallWrap
        key={call.id}
        callId={call.id}
        leaving={isLeaving}
        onGone={() =>
          setLeaving((current) => {
            const next = new Map(current);
            next.delete(call.id);
            return next;
          })
        }
      >
        <div className="min-h-0 overflow-hidden">
          <CoordinatorCallCard
            environmentId={environmentId}
            call={call}
            group={group}
            snapshotAt={snapshotAt}
            reconnecting={reconnecting}
          />
        </div>
      </CallWrap>
    ));

  return (
    <div data-calls-feed="" className="flex flex-col gap-1">
      {waits.length > 0 && (
        <section>
          <GroupHeader label={gt`Waits for you`} count={openWaits} dot />
          {renderCards(waits, "waits")}
        </section>
      )}
      {review.length > 0 && (
        <section>
          <GroupHeader label={gt`To review`} count={openReview} right={gt`after the fact`} />
          {renderCards(review, "review")}
        </section>
      )}
      {waits.length === 0 && review.length === 0 && (
        <Empty data-calls-empty="">
          <EmptyHeader>
            <EmptyMedia>
              <CircleCheckIcon aria-hidden className="size-4 text-icon-muted" />
            </EmptyMedia>
            <EmptyTitle>{gt`Nothing to review`}</EmptyTitle>
            <EmptyDescription>{gt`Direction calls land here after the coordinator makes them.`}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {reviewedToday.length > 0 && (
        <CollapsibleGroup label={gt`Reviewed today`} count={reviewedToday.length}>
          {reviewedToday.map((summary) => (
            <ReviewedRow
              key={summary.id}
              environmentId={environmentId}
              summary={summary}
              snapshotAt={snapshotAt}
              now={now}
              reconnecting={reconnecting}
            />
          ))}
        </CollapsibleGroup>
      )}
      {implementationToday.length > 0 && (
        <CollapsibleGroup
          label={gt`Implementation calls`}
          count={implementationToday.length}
          right={gt`on their runs`}
        >
          <ul className="space-y-1 px-2.5 pb-1 ps-7">
            {implementationToday.map((summary) => (
              <li
                key={summary.id}
                className="flex items-start gap-1.5 py-1 text-xs text-muted-foreground"
              >
                <ListChecksIcon aria-hidden className="mt-0.5 size-3 shrink-0 text-icon-muted" />
                <span>{summary.question}</span>
              </li>
            ))}
          </ul>
        </CollapsibleGroup>
      )}
    </div>
  );
}

export function CoordinatorCallsTab({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const feed = useCoordinatorFeed(environmentId);

  if (feed.kind === "loading") return <CallsSkeleton />;
  if (feed.kind === "unavailable") return null;
  if (feed.kind === "failed") {
    return (
      <div className="flex items-center gap-2 p-2.5 text-xs text-muted-foreground">
        <span>{feed.detail}</span>
        <Button size="xs" variant="outline" onClick={feed.retry}>
          {gt`Retry`}
        </Button>
      </div>
    );
  }
  return (
    <CallCards
      environmentId={environmentId}
      snapshot={feed.snapshot}
      reconnecting={feed.kind === "lost"}
    />
  );
}
