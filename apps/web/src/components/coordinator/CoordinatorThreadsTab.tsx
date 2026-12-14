import type {
  CoordinatorThreadGroup,
  CoordinatorThreadRecord,
  EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronRightIcon, ListTreeIcon } from "lucide-react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Skeleton } from "../ui/skeleton";
import { CoordinatorHostLine } from "./CoordinatorHostLine";
import { CoordinatorThreadRow } from "./CoordinatorThreadRow";
import { GROUP_LABELS, groupThreadRecords, type SettledFeed } from "./coordinatorView.logic";
import { useCoordinatorFeed, useCoordinatorNow } from "./useCoordinator";

const SKELETON_ROWS = [62, 48, 70, 55, 40, 58] as const;
const COLLAPSED_BY_DEFAULT: ReadonlySet<CoordinatorThreadGroup> = new Set(["paused", "done"]);

function earliestHoldEnd(records: ReadonlyArray<CoordinatorThreadRecord>): string | null {
  let earliest: string | null = null;
  for (const record of records) {
    if (record.hold === null) continue;
    if (earliest === null || Date.parse(record.hold.until) < Date.parse(earliest)) {
      earliest = record.hold.until;
    }
  }
  return earliest;
}

function GroupRows({
  records,
  feed,
  now,
  environmentId,
}: {
  readonly records: ReadonlyArray<CoordinatorThreadRecord>;
  readonly feed: SettledFeed;
  readonly now: Date;
  readonly environmentId: EnvironmentId;
}) {
  return records.map((record) => (
    <CoordinatorThreadRow
      key={record.threadId}
      record={record}
      feed={feed}
      now={now}
      environmentId={environmentId}
    />
  ));
}

function ThreadGroup({
  group,
  records,
  feed,
  now,
  environmentId,
}: {
  readonly group: CoordinatorThreadGroup;
  readonly records: ReadonlyArray<CoordinatorThreadRecord>;
  readonly feed: SettledFeed;
  readonly now: Date;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const label = m(GROUP_LABELS[group]);
  const rows = <GroupRows records={records} feed={feed} now={now} environmentId={environmentId} />;

  if (!COLLAPSED_BY_DEFAULT.has(group)) {
    return (
      <section data-thread-group={group} aria-label={label}>
        <h3 className="flex h-8 items-center gap-2 px-2.5 text-xs font-medium text-muted-foreground">
          {group === "needs-you" ? (
            <span aria-hidden data-attention-dot="" className="size-1.5 rounded-full bg-warning" />
          ) : null}
          <span>{label}</span>
          <span className="font-normal text-muted-foreground/80 tabular-nums">
            {records.length}
          </span>
        </h3>
        {rows}
      </section>
    );
  }

  const holdEnd = group === "paused" ? earliestHoldEnd(records) : null;
  return (
    <Collapsible data-thread-group={group} defaultOpen={false}>
      <CollapsibleTrigger className="group/group flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-xs font-medium text-muted-foreground outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.08]">
        <ChevronRightIcon
          aria-hidden
          className="size-3 shrink-0 text-icon-muted transition-transform duration-150 ease-out group-data-panel-open/group:rotate-90"
        />
        <span>{label}</span>
        <span className="font-normal text-muted-foreground/80 tabular-nums">{records.length}</span>
        {holdEnd === null ? null : (
          <span className="ms-auto text-2xs font-normal text-muted-foreground tabular-nums">
            {gt`until ${{
              time: formatDayAwareTimestamp(
                holdEnd,
                timestampFormat,
                now.getTime(),
                undefined,
                m,
              ),
            }}`}
          </span>
        )}
      </CollapsibleTrigger>
      <CollapsiblePanel>{rows}</CollapsiblePanel>
    </Collapsible>
  );
}

function LoadingRows() {
  const gt = useGT();
  return (
    <div aria-busy="true" aria-label={gt`Loading coordinated threads`} className="flex flex-col">
      {SKELETON_ROWS.map((width) => (
        <div key={width} data-skeleton-row="" className="flex flex-col gap-2 px-2.5 py-2.5">
          <Skeleton className="h-3" style={{ width: `${width}%` }} />
          <Skeleton className="h-2" style={{ width: `${Math.round(width * 0.6)}%` }} />
        </div>
      ))}
    </div>
  );
}

function EmptyThreads() {
  const gt = useGT();
  return (
    <div className="flex flex-col items-center px-6 pt-8 pb-6 text-center">
      <ListTreeIcon aria-hidden className="size-4 text-icon-muted" />
      <p className="mt-2 text-[13px] font-medium text-foreground/80">{gt`Nothing to oversee yet`}</p>
      <p className="mt-1 text-xs text-muted-foreground">
        {gt`A thread joins when the coordinator starts it, dispatch runs it, or you coordinate it from its menu.`}
      </p>
    </div>
  );
}

function CalmLine({ onTrack }: { readonly onTrack: number }) {
  const gt = useGT();
  return (
    <p data-calm-line="" className="flex items-center gap-1.5 px-2.5 pt-2 pb-1 text-xs">
      <CheckIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      <span className="font-medium text-foreground/80">{gt`Nothing needs you`}</span>
      <span className="text-muted-foreground tabular-nums">
        {gt`· ${{ count: onTrack }} on track`}
      </span>
    </p>
  );
}

function SettledThreads({
  feed,
  environmentId,
}: {
  readonly feed: SettledFeed;
  readonly environmentId: EnvironmentId;
}) {
  const now = useCoordinatorNow(environmentId);
  const groups = groupThreadRecords(feed.snapshot.threads);
  const count = (group: CoordinatorThreadGroup) =>
    groups.find((entry) => entry.group === group)?.records.length ?? 0;
  const calm = groups.length > 0 && count("needs-you") === 0 && count("watching") === 0;

  return (
    <div className="flex flex-col">
      <div className="flex flex-col pb-1">
        {groups.length === 0 ? <EmptyThreads /> : null}
        {calm ? <CalmLine onTrack={count("on-track")} /> : null}
        {groups.map(({ group, records }) => (
          <ThreadGroup
            key={group}
            group={group}
            records={records}
            feed={feed}
            now={now}
            environmentId={environmentId}
          />
        ))}
      </div>
      <div className="border-t border-border pt-1">
        <CoordinatorHostLine feed={feed} now={now} />
      </div>
    </div>
  );
}

/** The coordinator's overseen threads, grouped by how much each needs a look. */
export function CoordinatorThreadsTab({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const feed = useCoordinatorFeed(environmentId);
  if (feed.kind === "loading") return <LoadingRows />;
  if (feed.kind !== "live" && feed.kind !== "lost") return null;
  return <SettledThreads feed={feed} environmentId={environmentId} />;
}
