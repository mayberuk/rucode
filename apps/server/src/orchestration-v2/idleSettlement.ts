import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  legacyThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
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
 * Whether a settled thread's last settlement says its work is finished. Read from the command
 * receipts: retention prunes the settled event, and an older server drops unknown thread fields.
 */
export const settlementKind = Effect.fn("ThreadSettlementServiceV2.settlementKind")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const [receipt] = yield* sql<{ readonly commandId: string }>`
    SELECT command_id AS "commandId"
    FROM orchestration_command_receipts
    WHERE aggregate_kind = 'thread'
      AND aggregate_id = ${threadId}
      AND command_type IN ('thread.settle', 'thread.auto-settle')
      AND status = 'accepted'
    ORDER BY result_sequence DESC
    LIMIT 1
  `;
  if (receipt !== undefined) {
    return isIdleSettlementCommandId(CommandId.make(receipt.commandId))
      ? ("idle" as const)
      : ("finished" as const);
  }
  // A thread can be imported already settled, which leaves no receipt here.
  const imported = yield* sql`
    SELECT 1
    FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.historyOrigin') = 'v1_import'
  `;
  return imported.length > 0 ? ("finished" as const) : ("unknown" as const);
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
    readonly closedAt?: string | null | undefined;
    readonly mergedAt?: string | null | undefined;
  },
  nowMs: number,
): boolean {
  if (pullRequest.state === "open") return false;
  const landedAt = pullRequest.state === "merged" ? pullRequest.mergedAt : pullRequest.closedAt;
  return Date.parse(landedAt ?? "") + AGENT_THREAD_QUIET_MS > nowMs;
}
