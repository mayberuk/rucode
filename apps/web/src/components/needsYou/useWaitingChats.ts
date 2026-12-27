import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { hasListedQuestion } from "@t3tools/client-runtime/state/question-inbox-view";
import { resolveWaitingAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isListedThreadLineage } from "@t3tools/contracts";

import {
  resolveSidebarDecisionRowKeys,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
} from "~/components/Sidebar.logic";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useDispatchDecisionThreadKeys } from "~/pluginCards/live/liveAtoms";
import { useDelegatedUnderParent, useQuietThreadShells } from "~/state/entities";
import { useUiStateStore } from "~/uiStateStore";

import type { InboxView } from "./useQuestionInbox";

/**
 * Every chat whose row status waits for the person, oldest first. A question on the list never
 * takes its chat out; it only leaves out the chat's own words.
 */
export function useWaitingChats(view: InboxView) {
  const now = `${useNowMinute()}:00Z`;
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
      if (thread.settledOverride === "settled" || effectiveSnoozed(thread, { now })) return [];
      const status = resolveSidebarRowStatus({
        ...thread,
        lastVisitedAt: resolveThreadLastVisitedAt(thread.lastVisitedAt, lastVisitedAtById[key]),
        hasDispatchDecision: decisionRowKeys.has(key),
      });
      const ask = resolveWaitingAsk(thread, status);
      return ask === null ? [] : [{ thread, ask, listed: hasListedQuestion(view, thread) }];
    })
    .toSorted((left, right) => (left.ask.askedAt ?? "").localeCompare(right.ask.askedAt ?? ""));
}

export type WaitingChat = ReturnType<typeof useWaitingChats>[number];
