import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadAsk,
  type ThreadAsk,
  withoutQuestions,
} from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorThreadRecord } from "@t3tools/contracts/coordinator";

import { isOpenRecord } from "../../coordinator/coordinatorView.logic";
import {
  resolveSidebarDecisionRowKeys,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
} from "../../Sidebar.logic";

export interface ResolveAsksInput {
  /** Every loaded thread, listed or not: a decision on an unlisted one belongs to an ancestor. */
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  /** The threads that have a row. */
  readonly listed: ReadonlyArray<EnvironmentThreadShell>;
  readonly coordinatorThreadIds: ReadonlyMap<EnvironmentId, ThreadId>;
  readonly decisionThreadKeys: ReadonlySet<string>;
  /** Coordinators' records, by `scopedThreadKey`. */
  readonly records: ReadonlyMap<string, CoordinatorThreadRecord>;
  /** Set up, on and reachable: the questions Chief holds are asked there, not on these rows. */
  readonly chiefOn: boolean;
  readonly questionsWithChief: ReadonlySet<string>;
  readonly lastVisitedAtById: Readonly<Record<string, string>>;
}

const keyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/** What each thread waits on the person for, or null when nothing does. */
export function resolveAsks(
  input: ResolveAsksInput,
): (thread: EnvironmentThreadShell) => ThreadAsk | null {
  const rowKeys = new Set(input.listed.map(keyOf));
  const decisionRowKeys = resolveSidebarDecisionRowKeys({
    threads: input.threads.map((thread) => ({
      key: keyOf(thread),
      parentKey:
        thread.lineage.parentThreadId === null
          ? null
          : scopedThreadKey(scopeThreadRef(thread.environmentId, thread.lineage.parentThreadId)),
    })),
    decisionThreadKeys: input.decisionThreadKeys,
    isListed: (key) => rowKeys.has(key),
  });
  return (shell) => {
    const key = keyOf(shell);
    const isCoordinator = input.coordinatorThreadIds.get(shell.environmentId) === shell.id;
    // A question from one of the person's own chats stays on that chat too.
    const thread =
      input.chiefOn && (isCoordinator || shell.source.overseenByThreadId != null)
        ? withoutQuestions(shell, (question) =>
            input.questionsWithChief.has(JSON.stringify([shell.environmentId, shell.id, question])),
          )
        : shell;
    const record = input.records.get(key);
    return resolveThreadAsk({
      thread,
      status: resolveSidebarRowStatus({
        ...thread,
        lastVisitedAt: resolveThreadLastVisitedAt(
          thread.lastVisitedAt,
          input.lastVisitedAtById[key],
        ),
        hasDispatchDecision: decisionRowKeys.has(key),
      }),
      record: record !== undefined && isOpenRecord(record) ? record : null,
    });
  };
}
