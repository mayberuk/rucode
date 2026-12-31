import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { listedQuestionsOf } from "@t3tools/client-runtime/state/question-inbox-view";
import {
  askBesidesListed,
  resolveWaitingAsk,
  withoutQuestions,
} from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isLeftToCoordinator, threadOwnership } from "@t3tools/client-runtime/state/threads";
import type { CoordinatorThreadRecord } from "@t3tools/contracts/coordinator";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";

import { coordinatorHomesAtom } from "~/components/coordinator/useCoordinator";
import {
  resolveSidebarDecisionRowKeys,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
  useSnoozeWakeClock,
} from "~/components/Sidebar.logic";
import { useDispatchDecisionThreadKeys } from "~/pluginCards/live/liveAtoms";
import { useQuietThreadShells } from "~/state/entities";
import { useUiStateStore } from "~/uiStateStore";

import type { InboxView } from "./useQuestionInbox";

/** Whether a record says the chat waits for the person, or did and is too old to tell. */
function mayWaitForPerson({ waitingOn }: CoordinatorThreadRecord, generatedAt: string) {
  if (waitingOn.value !== null) return waitingOn.value.kind === "person";
  return (
    waitingOn.observedAt !== null &&
    waitingOn.budgetSeconds !== null &&
    Date.parse(waitingOn.observedAt) + waitingOn.budgetSeconds * 1000 < Date.parse(generatedAt)
  );
}

/**
 * For each environment whose coordinator is on and whose records are live: the coordinator, and the
 * chats that may wait for the person. Elsewhere nobody is sure to hear a chat, so all stay listed.
 */
function useCoordinatorRecords() {
  const homes = useAtomValue(coordinatorHomesAtom);
  return new Map(
    homes.flatMap(({ environmentId, feed }) =>
      feed.kind === "live" && (feed.snapshot.runState ?? "on") === "on"
        ? [
            [
              environmentId,
              {
                coordinator: feed.snapshot.coordinatorThreadId,
                listed: new Set(
                  feed.snapshot.threads
                    .filter((record) => mayWaitForPerson(record, feed.snapshot.generatedAt))
                    .map((record) => record.threadId),
                ),
              },
            ] as const,
          ]
        : [],
    ),
  );
}

/**
 * Every chat whose row status waits for the person, oldest first, also when it is settled.
 * A snoozed chat is left off until it wakes, and one a coordinator runs unless it says it waits
 * for the person. `unlistedAsk` is null when the list already shows all it asks.
 */
export function useWaitingChats(view: InboxView) {
  const withChief = new Set(
    view.withChief?.map(({ environmentId, threadId, key }) =>
      JSON.stringify([environmentId, threadId, key]),
    ),
  );
  const lastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const threads = useQuietThreadShells().map((thread) => ({
    thread,
    key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    parentKey:
      thread.lineage.parentThreadId === null
        ? null
        : scopedThreadKey(scopeThreadRef(thread.environmentId, thread.lineage.parentThreadId)),
  }));
  const coordinatorRecords = useCoordinatorRecords();
  const now = new Date(useSnoozeWakeClock(threads.map(({ thread }) => thread))).toISOString();
  const rows = threads.filter(
    ({ thread }) => thread.archivedAt === null && isListedThreadLineage(thread.lineage),
  );
  const rowKeys = new Set(rows.map(({ key }) => key));
  const decisionRowKeys = resolveSidebarDecisionRowKeys({
    threads,
    decisionThreadKeys: useDispatchDecisionThreadKeys([
      ...new Set(threads.map(({ thread }) => thread.environmentId)),
    ]),
    isListed: (key) => rowKeys.has(key),
  });
  const waiting = rows.flatMap(({ thread: shell, key }) => {
    if (effectiveSnoozed(shell, { now })) return [];
    const records = coordinatorRecords.get(shell.environmentId);
    // Only the current coordinator hears of a chat's question, so another's chats stay listed.
    if (
      isLeftToCoordinator(shell) &&
      records?.coordinator === threadOwnership(shell).runByThreadId &&
      !records.listed.has(shell.id) &&
      !decisionRowKeys.has(key)
    )
      return [];
    const thread = withoutQuestions(shell, (question) =>
      withChief.has(JSON.stringify([shell.environmentId, shell.id, question])),
    );
    const status = resolveSidebarRowStatus({
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(thread.lastVisitedAt, lastVisitedAtById[key]),
      hasDispatchDecision: decisionRowKeys.has(key),
    });
    const ask = resolveWaitingAsk(thread, status);
    if (ask === null) return [];
    const listed = listedQuestionsOf(view, thread);
    return [
      {
        thread,
        ask,
        unlistedAsk: askBesidesListed(thread, ask, listed),
        listedCount: listed.length,
      },
    ];
  });
  const asking = new Set(
    waiting.map(({ thread }) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
  );
  return waiting
    .filter(({ thread }) => {
      const parent = thread.delegatedFrom;
      return (
        !parent ||
        !asking.has(scopedThreadKey(scopeThreadRef(parent.environmentId, parent.threadId)))
      );
    })
    .toSorted((left, right) => (left.ask.askedAt ?? "").localeCompare(right.ask.askedAt ?? ""));
}

export type WaitingChat = ReturnType<typeof useWaitingChats>[number];
