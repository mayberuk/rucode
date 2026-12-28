import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { listedQuestionsOf } from "@t3tools/client-runtime/state/question-inbox-view";
import {
  askBesidesListed,
  resolveWaitingAsk,
} from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { isRecordedQuestion } from "@t3tools/client-runtime/state/threads";
import { isListedThreadLineage } from "@t3tools/contracts";

import {
  resolveSidebarDecisionRowKeys,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
} from "~/components/Sidebar.logic";
import { useDispatchDecisionThreadKeys } from "~/pluginCards/live/liveAtoms";
import { useQuietThreadShells } from "~/state/entities";
import { useUiStateStore } from "~/uiStateStore";

import type { InboxView } from "./useQuestionInbox";

/**
 * Every chat whose row status waits for the person, oldest first, also when it is settled or
 * snoozed. `unlistedAsk` is null when the list already shows all it asks.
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
  const waiting = rows.flatMap(({ thread, key }) => {
    const status = resolveSidebarRowStatus({
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(thread.lastVisitedAt, lastVisitedAtById[key]),
      hasDispatchDecision: decisionRowKeys.has(key),
    });
    const { openQuestions, openQuestionCount, pendingRuntimeRequest } = thread.source;
    if (
      status === "input" &&
      withChief.size &&
      openQuestions?.length &&
      (pendingRuntimeRequest
        ? isRecordedQuestion(pendingRuntimeRequest.id)
        : !thread.pendingSubagentRequest)
    ) {
      const visible = openQuestions.filter(
        (q) => !withChief.has(JSON.stringify([thread.environmentId, thread.id, q.key])),
      );
      const count =
        (openQuestionCount ?? openQuestions.length) - openQuestions.length + visible.length;
      if (!count) return [];
      thread = {
        ...thread,
        source: { ...thread.source, openQuestions: visible, openQuestionCount: count },
      };
    }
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
