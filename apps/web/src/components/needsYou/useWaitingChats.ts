import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { listedQuestionsOf } from "@t3tools/client-runtime/state/question-inbox-view";
import {
  askBesidesListed,
  resolveWaitingAsk,
} from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { isListedThreadLineage } from "@t3tools/contracts";

import {
  resolveSidebarDecisionRowKeys,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
} from "~/components/Sidebar.logic";
import { useDispatchDecisionThreadKeys } from "~/pluginCards/live/liveAtoms";
import { useDelegatedUnderParent, useQuietThreadShells } from "~/state/entities";
import { useUiStateStore } from "~/uiStateStore";

import type { InboxView } from "./useQuestionInbox";

/**
 * Every chat whose row status waits for the person, oldest first, also when it is settled or
 * snoozed. `unlistedAsk` is null when the list already shows all it asks.
 */
export function useWaitingChats(view: InboxView) {
  const delegatedUnderParent = useDelegatedUnderParent();
  const lastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const threads = useQuietThreadShells().map((thread) => ({
    thread,
    key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    parentKey:
      thread.lineage.parentThreadId === null
        ? null
        : scopedThreadKey(scopeThreadRef(thread.environmentId, thread.lineage.parentThreadId)),
  }));
  const rows = threads.filter(
    ({ thread, key }) =>
      thread.archivedAt === null &&
      isListedThreadLineage(thread.lineage) &&
      !delegatedUnderParent.has(key),
  );
  const rowKeys = new Set(rows.map(({ key }) => key));
  const decisionRowKeys = resolveSidebarDecisionRowKeys({
    threads,
    decisionThreadKeys: useDispatchDecisionThreadKeys([
      ...new Set(threads.map(({ thread }) => thread.environmentId)),
    ]),
    isListed: (key) => rowKeys.has(key),
  });
  return rows
    .flatMap(({ thread, key }) => {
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
    })
    .toSorted((left, right) => (left.ask.askedAt ?? "").localeCompare(right.ask.askedAt ?? ""));
}

export type WaitingChat = ReturnType<typeof useWaitingChats>[number];
