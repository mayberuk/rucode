import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { listedQuestionsOf } from "@t3tools/client-runtime/state/question-inbox-view";
import {
  askBesidesListed,
  resolveWaitingAsk,
  withoutQuestions,
} from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isLeftToCoordinator } from "@t3tools/client-runtime/state/threads";
import { type EnvironmentId, isListedThreadLineage, type ThreadId } from "@t3tools/contracts";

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

/**
 * For each environment whose coordinator records are live, the chats that say they wait for the
 * person. Without records an environment is absent, so its chats stay listed.
 */
function useChatsWaitingForPerson(): ReadonlyMap<EnvironmentId, ReadonlySet<ThreadId>> {
  const homes = useAtomValue(coordinatorHomesAtom);
  return new Map(
    homes.flatMap(({ environmentId, feed }) =>
      feed.kind === "live"
        ? [
            [
              environmentId,
              new Set(
                feed.snapshot.threads
                  .filter((record) => record.waitingOn.value?.kind === "person")
                  .map((record) => record.threadId),
              ),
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
  const waitingForPerson = useChatsWaitingForPerson();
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
    if (
      isLeftToCoordinator(shell) &&
      waitingForPerson.get(shell.environmentId)?.has(shell.id) === false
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
