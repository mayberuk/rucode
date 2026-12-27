import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { chatsNotListed } from "@t3tools/client-runtime/state/question-inbox-view";
import { resolveThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isListedThreadLineage } from "@t3tools/contracts";

import { useCoordinatorHomes } from "~/components/coordinator/useCoordinator";
import { resolveSidebarRowStatus, resolveThreadLastVisitedAt } from "~/components/Sidebar.logic";
import { coordinatedRecord } from "~/components/sidebar/coordinatorSidebar.logic";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useDispatchDecisionThreadKeys } from "~/pluginCards/live/liveAtoms";
import { useDelegatedUnderParent, useQuietThreadShells } from "~/state/entities";
import { useUiStateStore } from "~/uiStateStore";

import type { InboxView } from "./useQuestionInbox";

/** The threads that wait for the user in their own chat, oldest first. */
export function useWaitingChats(view: InboxView) {
  const now = `${useNowMinute()}:00Z`;
  const homes = useCoordinatorHomes();
  const delegatedUnderParent = useDelegatedUnderParent();
  const lastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const shells = useQuietThreadShells().filter(
    (thread) =>
      thread.archivedAt === null &&
      thread.settledOverride !== "settled" &&
      isListedThreadLineage(thread.lineage) &&
      !delegatedUnderParent.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))) &&
      !effectiveSnoozed(thread, { now }),
  );
  const decisionThreadKeys = useDispatchDecisionThreadKeys([
    ...new Set(shells.map(({ environmentId }) => environmentId)),
  ]);
  const chats = shells.flatMap((thread) => {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const ask = resolveThreadAsk({
      thread,
      status: resolveSidebarRowStatus({
        ...thread,
        lastVisitedAt: resolveThreadLastVisitedAt(thread.lastVisitedAt, lastVisitedAtById[key]),
        hasDispatchDecision: decisionThreadKeys.has(key),
      }),
      record: homes.flatMap(({ environmentId, threadId, feed }) => {
        const home = { environmentId, coordinatorThreadId: threadId, feed };
        return coordinatedRecord(home, thread.environmentId, thread.id)?.record ?? [];
      })[0],
    });
    return ask === null ? [] : [{ thread, ask }];
  });
  return chatsNotListed(chats, view).toSorted((left, right) =>
    (left.ask.askedAt ?? "").localeCompare(right.ask.askedAt ?? ""),
  );
}

export type WaitingChat = ReturnType<typeof useWaitingChats>[number];
