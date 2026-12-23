import { CommandId, type ThreadId } from "@t3tools/contracts";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import {
  legacyThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

const IDLE_SETTLEMENT_COMMAND_PREFIX = "server:idle-settle:";
export const AGENT_THREAD_QUIET_MS = 10 * 60 * 1_000;

/** Settles for display only; see `isIdleSettlementCommandId`. */
export function idleSettlementCommandId(threadId: ThreadId, uuid: string): CommandId {
  return CommandId.make(`${IDLE_SETTLEMENT_COMMAND_PREFIX}${threadId}:${uuid}`);
}

/** A thread settled without proof that its work landed; it keeps its terminals and runs no settle script. */
export function isIdleSettlementCommandId(commandId: CommandId | null): boolean {
  return commandId !== null && commandId.startsWith(IDLE_SETTLEMENT_COMMAND_PREFIX);
}

/**
 * Whether the settlement stamped `settledAt` was an idle one. Read from the stored event: domain
 * events and the projection carry no command id, and a queued settle script outlives this process.
 */
export const isIdleSettlement = Effect.fn("ThreadSettlementServiceV2.isIdleSettlement")(function* (
  orchestrator: Pick<
    Orchestrator.OrchestratorV2["Service"],
    "getThreadEventSequence" | "streamStoredEventsFrom"
  >,
  threadId: ThreadId,
  settledAt: DateTime.Utc,
) {
  // Without an upper bound the stream goes on to follow new events and never ends.
  const throughSequence = yield* orchestrator.getThreadEventSequence(threadId);
  const settledAtMs = DateTime.toEpochMillis(settledAt);
  const commandId = yield* orchestrator
    .streamStoredEventsFrom({ threadId, eventType: "thread.settled", throughSequence })
    .pipe(
      Stream.runFold(
        (): CommandId | null => null,
        (found, stored) =>
          stored.event.type === "thread.settled" &&
          stored.event.payload.settledAt !== null &&
          DateTime.toEpochMillis(stored.event.payload.settledAt) === settledAtMs
            ? stored.commandId
            : found,
      ),
    );
  return isIdleSettlementCommandId(commandId);
});

/**
 * The thread's own work may not have landed, so its cleanup still has to follow that pull request.
 * A stored reference carries no state, so one that no link covers counts as open.
 */
export function mayHaveOpenPullRequest(
  thread: Pick<
    ProjectionStore.ProjectionSettlementCandidate,
    "pullRequests" | "linkedPullRequest" | "branchPullRequest"
  >,
): boolean {
  const links = visibleThreadPullRequests(thread.pullRequests ?? []);
  if (links.some((link) => link.snapshot === null || link.snapshot.state === "open")) return true;
  const linked = new Set(links.map(threadPullRequestKeyOf));
  return [thread.linkedPullRequest, thread.branchPullRequest].some(
    (reference) =>
      reference != null &&
      !linked.has(threadPullRequestKeyOf(legacyThreadPullRequestKey(reference))),
  );
}

/** Too soon after the merge or close to settle an agent thread, which is not idle either. */
export function landedWithinQuietPeriod(
  pullRequest: {
    readonly state: "open" | "closed" | "merged";
    readonly closedAt?: string | null;
    readonly mergedAt?: string | null;
  },
  nowMs: number,
): boolean {
  if (pullRequest.state === "open") return false;
  const landedAt = pullRequest.state === "merged" ? pullRequest.mergedAt : pullRequest.closedAt;
  return Date.parse(landedAt ?? "") + AGENT_THREAD_QUIET_MS > nowMs;
}
