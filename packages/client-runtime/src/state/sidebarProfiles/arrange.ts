import type { CoordinatorThreadRecord } from "@t3tools/contracts";

import { threadKey } from "../entities.ts";
import type { EnvironmentThreadShell } from "../models.ts";
import { adjacentGroupMembers } from "../threadGroups.ts";
import { isThreadWorking, sortWorkingThreadsBySend } from "../threadInbox.ts";
import type { ThreadListPartition } from "../threadList.ts";
import { effectiveSnoozed } from "../threadSettled.ts";
import {
  resolveThreadActivityTimestamp,
  sortSettledThreads,
  toSortableTimestamp,
} from "../threadSort.ts";
import type { ThreadAsk } from "./attention.ts";
import { resolveDriverFact } from "./liveFacts.ts";

export { driverName } from "./driverName.ts";

/** One workspace's threads, as `partitionThreadList` split them. */
export interface ArrangeWorkspaceInput extends Pick<
  ThreadListPartition<EnvironmentThreadShell>,
  | "pinnedThreads"
  | "activeThreads"
  | "workingThreads"
  | "snoozedThreads"
  | "settledThreads"
  | "coordinatedThreads"
> {
  /** The workspace coordinator's own thread; null when it has none or it is in another workspace. */
  readonly coordinator: EnvironmentThreadShell | null;
  readonly askOf: (thread: EnvironmentThreadShell) => ThreadAsk | null;
  readonly recordOf?: (thread: EnvironmentThreadShell) => CoordinatorThreadRecord | null;
  readonly chiefOn?: boolean;
  readonly projectKeyOf: (thread: EnvironmentThreadShell) => string;
  readonly now: string;
}

export interface WaitingThread {
  readonly thread: EnvironmentThreadShell;
  readonly ask: ThreadAsk;
}

/** Every thread is in exactly one of these. */
export interface WorkspaceArrangement {
  readonly coordinator: {
    readonly thread: EnvironmentThreadShell;
    readonly ask: ThreadAsk | null;
  } | null;
  /** Oldest ask first; asks of unknown age last. */
  readonly waiting: ReadonlyArray<WaitingThread>;
  readonly drivers: ReadonlyArray<EnvironmentThreadShell>;
  readonly driverAsks: ReadonlyMap<EnvironmentThreadShell, ThreadAsk>;
  readonly quiet: ReadonlyArray<EnvironmentThreadShell>;
  readonly inProgress: ReadonlyArray<EnvironmentThreadShell>;
  readonly snoozed: ReadonlyArray<EnvironmentThreadShell>;
  readonly settled: ReadonlyArray<EnvironmentThreadShell>;
  /** The waiting rows, plus the coordinator's ask when there is no Chief. */
  readonly waitingCount: number;
}

type Place = "snoozed" | "settled" | "waiting" | "drivers" | "inProgress" | "pinned" | "quiet";

/** When two shells of one thread disagree, the lower rank wins. */
const PLACE_RANK: Record<Place, number> = {
  snoozed: 0,
  settled: 1,
  drivers: 2,
  waiting: 3,
  inProgress: 4,
  pinned: 5,
  quiet: 6,
};

interface Placed {
  readonly thread: EnvironmentThreadShell;
  readonly place: Place;
  readonly ask: ThreadAsk | null;
}

export function arrangeWorkspace(input: ArrangeWorkspaceInput): WorkspaceArrangement {
  const { askOf, coordinator } = input;
  const coordinatorKey = coordinator === null ? null : keyOf(coordinator);
  const placed = new Map<string, Placed>();
  const put = (thread: EnvironmentThreadShell, place: Place, ask: ThreadAsk | null = null) => {
    const key = keyOf(thread);
    if (key === coordinatorKey) return;
    const held = placed.get(key);
    if (held !== undefined && PLACE_RANK[held.place] <= PLACE_RANK[place]) return;
    placed.set(key, { thread, place, ask });
  };
  const putAwake = (thread: EnvironmentThreadShell, place: Place, ask: ThreadAsk | null) => {
    if (thread.settledOverride === "settled") put(thread, "settled");
    else if (place === "drivers") put(thread, place, ask);
    else if (ask !== null) put(thread, "waiting", ask);
    else put(thread, place);
  };

  for (const thread of input.snoozedThreads) {
    const ask = askOf(thread);
    if (isNewerThanSnooze(ask, thread)) {
      putAwake(thread, isRunBy(coordinator, thread) ? "drivers" : "quiet", ask);
    } else put(thread, "snoozed");
  }
  for (const thread of input.settledThreads) put(thread, "settled");
  const putListed = (threads: ReadonlyArray<EnvironmentThreadShell>, place: Place) => {
    for (const thread of threads) {
      const ask = askOf(thread);
      if (isRunBy(coordinator, thread)) putAwake(thread, "drivers", ask);
      else put(thread, ask === null ? place : "waiting", ask);
    }
  };
  putListed(input.pinnedThreads, "pinned");
  putListed(input.activeThreads, "quiet");
  putListed(input.workingThreads, "inProgress");
  for (const thread of input.coordinatedThreads) {
    const ask = askOf(thread);
    if (effectiveSnoozed(thread, { now: input.now }) && !isNewerThanSnooze(ask, thread)) {
      put(thread, "snoozed");
    } else {
      putAwake(thread, isRunBy(coordinator, thread) ? "drivers" : unfoldedPlace(thread), ask);
    }
  }

  const all = [...placed.values()];
  const inPlace = (place: Place) =>
    all.flatMap((entry) => (entry.place === place ? [entry.thread] : []));
  const waiting = all
    .flatMap(({ thread, place, ask }) =>
      place === "waiting" && ask !== null ? [{ thread, ask }] : [],
    )
    .sort(byOldestAsk);
  const sortedDrivers = all
    .filter(({ place }) => place === "drivers")
    .map(({ thread, ask }) => {
      const record = input.recordOf?.(thread) ?? null;
      const rank = isDriverTroubled(thread, ask, record)
        ? 0
        : ask !== null || record?.waitingOn.value?.kind === "person"
          ? 1
          : 2;
      return { thread, ask, rank, latest: timeOf(resolveThreadActivityTimestamp(thread)) };
    })
    .sort(
      (left, right) =>
        left.rank - right.rank ||
        compareTimes(right.latest, left.latest) ||
        compareKeys(left.thread, right.thread),
    );
  const coordinatorAsk = coordinator === null ? null : askOf(coordinator);
  return {
    coordinator: coordinator === null ? null : { thread: coordinator, ask: coordinatorAsk },
    waiting,
    drivers: sortedDrivers.map(({ thread }) => thread),
    driverAsks: new Map(
      sortedDrivers.flatMap(({ thread, ask }) => (ask === null ? [] : [[thread, ask]])),
    ),
    quiet: [...inPlace("pinned"), ...quietThreadOrder(inPlace("quiet"), input.projectKeyOf)],
    inProgress: sortWorkingThreadsBySend(inPlace("inProgress")),
    snoozed: adjacentGroupMembers(inPlace("snoozed").sort(byWakeTime), true),
    settled: sortSettledThreads(inPlace("settled")),
    waitingCount: waiting.length + (input.chiefOn || coordinatorAsk === null ? 0 : 1),
  };
}

export function isDriverTroubled(
  thread: EnvironmentThreadShell,
  ask: ThreadAsk | null,
  record: CoordinatorThreadRecord | null,
): boolean {
  const fact = resolveDriverFact({ record, initiative: null, idleSinceMs: null });
  return (
    ask?.kind === "failed" ||
    thread.source.status === "failed" ||
    record?.health === "failed" ||
    // Asking the coordinator is routine; the other blockers are trouble.
    (fact?.kind === "blocker" &&
      fact.waitingOn.kind !== "coordinator" &&
      fact.waitingOn.kind !== "dispatch-decision")
  );
}

/**
 * Threads beside others of their project, both by newest conversation. Only a person's message or a
 * new thread moves a row.
 */
export function quietThreadOrder(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  projectKeyOf: (thread: EnvironmentThreadShell) => string,
): ReadonlyArray<EnvironmentThreadShell> {
  const byProject = new Map<string, EnvironmentThreadShell[]>();
  for (const thread of sortNewestFirst(threads, conversationTime)) {
    const key = projectKeyOf(thread);
    const members = byProject.get(key);
    if (members === undefined) byProject.set(key, [thread]);
    else members.push(thread);
  }
  // Newest first, so each project was met at its newest thread and the map is already in order.
  return [...byProject.values()].flat();
}

const keyOf = (thread: EnvironmentThreadShell) =>
  threadKey({ environmentId: thread.environmentId, threadId: thread.id });

const timeOf = (iso: string | null | undefined) =>
  toSortableTimestamp(iso ?? undefined) ?? Number.NEGATIVE_INFINITY;

/** Agent messages and wakes move `latestUserMessageAt`; servers that tell them apart say so. */
const conversationTime = (thread: EnvironmentThreadShell) =>
  timeOf(
    (thread.latestUserAuthoredMessageAt === undefined
      ? thread.latestUserMessageAt
      : thread.latestUserAuthoredMessageAt) ?? thread.createdAt,
  );

const isNewerThanSnooze = (ask: ThreadAsk | null, thread: EnvironmentThreadShell) => {
  const askedAt = toSortableTimestamp(ask?.askedAt ?? undefined);
  const snoozedAt = toSortableTimestamp(thread.snoozedAt ?? undefined);
  return askedAt !== null && snoozedAt !== null && askedAt > snoozedAt;
};

const isRunBy = (coordinator: EnvironmentThreadShell | null, thread: EnvironmentThreadShell) =>
  coordinator !== null &&
  thread.environmentId === coordinator.environmentId &&
  thread.source.overseenByThreadId === coordinator.id;

/** Where the partition would list a coordinated thread if no coordinator ran it. */
const unfoldedPlace = (thread: EnvironmentThreadShell): Place => {
  if (thread.pinnedAt !== null) return "pinned";
  return !thread.group && isThreadWorking(thread) ? "inProgress" : "quiet";
};

const compareKeys = (left: EnvironmentThreadShell, right: EnvironmentThreadShell) => {
  const leftKey = keyOf(left);
  const rightKey = keyOf(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
};

const compareTimes = (left: number, right: number) => (left === right ? 0 : left < right ? -1 : 1);

const byOldestAsk = (left: WaitingThread, right: WaitingThread) =>
  compareTimes(
    toSortableTimestamp(left.ask.askedAt ?? undefined) ?? Number.POSITIVE_INFINITY,
    toSortableTimestamp(right.ask.askedAt ?? undefined) ?? Number.POSITIVE_INFINITY,
  ) || compareKeys(left.thread, right.thread);

const byWakeTime = (left: EnvironmentThreadShell, right: EnvironmentThreadShell) =>
  compareTimes(timeOf(left.snoozedUntil), timeOf(right.snoozedUntil));

const sortNewestFirst = (
  threads: ReadonlyArray<EnvironmentThreadShell>,
  time: (thread: EnvironmentThreadShell) => number,
) =>
  [...threads].sort(
    (left, right) => compareTimes(time(right), time(left)) || compareKeys(left, right),
  );
