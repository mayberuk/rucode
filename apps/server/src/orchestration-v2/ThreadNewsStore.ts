import type { ThreadId, MessageId, CommandId } from "@t3tools/contracts/baseSchemas";
import {
  isDeliveredProviderTurn,
  RUN_FORCE_STOPPED_BY_USER_REASON,
  RUN_STOPPED_BY_USER_REASON,
  ThreadNewsItem,
  type ThreadNewsTransfer,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";

const detailJson = Schema.fromJsonString(ThreadNewsItem.fields.detail);
const encodeDetail = Schema.encodeSync(detailJson);
const decodeDetail = Schema.decodeUnknownEffect(detailJson);

export const addNews = Effect.fn("ThreadNewsStore.add")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  items: readonly ThreadNewsItem[],
  transfer?: ThreadNewsTransfer,
) {
  const rows = items.map((item) => ({ item, tries: 0, nextTry: 0, uncertain: false }));
  for (const { item, tries, nextTry, uncertain } of transfer?.waiting ?? rows) {
    const detail = transfer ? { ...item.detail, transferred: true as const } : item.detail;
    yield* sql`INSERT INTO thread_news
      (thread_id,source,subject,happening_key,sentence,link,happened_at,detail_json,state,tries,next_try,uncertain)
      VALUES (${threadId},'pull-request',${item.subject},${item.happeningKey},${item.sentence},${item.link},
        ${item.happenedAt},${encodeDetail(detail)},'waiting',${tries},${nextTry},${Number(uncertain)})
      ON CONFLICT(thread_id,subject,happening_key) DO NOTHING`;
  }
  for (const key of transfer?.told ?? []) {
    yield* sql`INSERT INTO thread_news
      (thread_id,source,subject,happening_key,sentence,link,happened_at,detail_json,state,finished_at)
      VALUES (${threadId},'pull-request',${key.subject},${key.happeningKey},'','','','{}','told',${key.finishedAt})
      ON CONFLICT(thread_id,subject,happening_key) DO UPDATE SET state='told',finished_at=excluded.finished_at`;
  }
});

export const stoppedByPerson = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId | Statement.Fragment,
) => sql`EXISTS (
  SELECT 1 FROM orchestration_v2_projection_turn_items stop
  WHERE stop.thread_id=${threadId} AND stop.type='run_interrupt_request' AND stop.status <> 'cancelled'
    AND stop.run_id=(SELECT run_id FROM orchestration_v2_projection_runs
      WHERE thread_id=${threadId} AND status NOT IN ('queued','rolled_back') ORDER BY ordinal DESC LIMIT 1)
    AND json_extract(stop.payload_json,'$.message') IN (${RUN_STOPPED_BY_USER_REASON},${RUN_FORCE_STOPPED_BY_USER_REASON})
)`;

export const openNews = Effect.fn("ThreadNewsStore.open")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const rows = yield* sql<{
    id: number;
    subject: string;
    happening_key: string;
    sentence: string;
    link: string;
    happened_at: string;
    detail_json: string;
    state: "waiting" | "sent";
    command_id: CommandId | null;
    message_id: MessageId | null;
    tries: number;
    next_try: number;
    uncertain: number;
  }>`SELECT * FROM thread_news WHERE thread_id=${threadId} AND state IN ('waiting','sent') ORDER BY id`;
  return yield* Effect.forEach(rows, (row) =>
    decodeDetail(row.detail_json).pipe(
      Effect.map((detail) => ({
        id: row.id,
        state: row.state,
        commandId: row.command_id,
        messageId: row.message_id,
        tries: row.tries,
        nextTry: row.next_try,
        uncertain: row.uncertain === 1,
        item: {
          subject: row.subject,
          happeningKey: row.happening_key,
          sentence: row.sentence,
          link: row.link,
          happenedAt: row.happened_at,
          detail,
        },
      })),
    ),
  );
});

export function relevance(item: ThreadNewsItem, links: readonly ThreadPullRequestLink[]) {
  const d = item.detail;
  if (d.transferred) return "current";
  const link = links.find(
    (candidate) =>
      candidate.source !== "stack-dismissed" && threadPullRequestKeyOf(candidate) === item.subject,
  );
  const watch = link?.watch ?? link?.endedWatch;
  if (!link || !watch) return "stale";
  // A watch turned off and on keeps what the last one knew of the checks, and will not find it again.
  if (watch.startedAt !== d.startedAt && (d.ended || d.kind === "remarks")) return "stale";
  if (d.ended || d.kind === "remarks")
    return link.watch || watch.endedWithNews ? "current" : "stale";
  if (
    !link.watch ||
    link.snapshot?.state === "merged" ||
    (link.snapshot?.state === "closed" &&
      Date.parse(link.snapshot.syncedAt) >= Date.parse(d.startedAt))
  )
    return "stale";
  if (watch.checksPending === undefined || watch.pushedAt !== undefined) return "hold";
  if (d.headSha !== null && watch.headSha !== d.headSha) return "stale";
  switch (d.kind) {
    case "checks-failed":
      return d.check && watch.failedRuns?.includes(d.check) ? "current" : "stale";
    case "checks-passed":
      if (d.round !== watch.checksRound) return "stale";
      if (watch.passed) return "current";
      return watch.passedChecks.length > 0 ? "hold" : "stale";
    case "checks-finished":
      if (d.round !== watch.checksRound || !watch.failedChecks.length) return "stale";
      return watch.checksPending || watch.quietChecks || watch.awaitingApproval?.length
        ? "hold"
        : "current";
    case "checks-awaiting-approval":
      return watch.approvalRounds?.active.some(
        ({ key, round }) => key === d.check && round === d.round,
      )
        ? "current"
        : "stale";
    case "conflicting":
      return watch.conflicting && d.round === watch.conflictRound ? "current" : "stale";
    case "needs-rebase":
      return watch.rebaseRequired && d.round === watch.rebaseRound ? "current" : "stale";
    case "checks-stuck":
      return watch.quietChecks?.told && watch.quietRound === d.round ? "current" : "stale";
    case "no-checks":
      if (d.check === "unread") return watch.checksUnreadSince === null ? "current" : "stale";
      return watch.checksPending || watch.passed || watch.failedChecks.length ? "stale" : "current";
    default:
      return "current";
  }
}

export const outcome = Effect.fn("ThreadNewsStore.outcome")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  commandId: CommandId,
  messageId: MessageId,
) {
  const [receipt] = yield* sql<{ status: string }>`SELECT status FROM orchestration_command_receipts
    WHERE command_id=${commandId} AND aggregate_id=${threadId}`;
  if (receipt?.status === "rejected") return "retry" as const;
  const attempts = yield* sql<{
    status: string;
    turn: string | null;
    dropped: number | null;
    handoff: string | null;
    started: string | null;
  }>`SELECT r.status, t.provider_turn_id AS turn,json_extract(t.payload_json,'$.promptDropped') AS dropped,
      json_extract(a.payload_json,'$.promptHandoff') AS handoff,json_extract(a.payload_json,'$.startedAt') AS started
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_runs r ON r.run_id=m.run_id AND r.thread_id=m.thread_id
    LEFT JOIN orchestration_v2_projection_run_attempts a ON a.run_id=r.run_id AND a.thread_id=r.thread_id
    LEFT JOIN orchestration_v2_projection_provider_turns t ON t.run_attempt_id=a.attempt_id AND t.thread_id=a.thread_id
    WHERE m.thread_id=${threadId} AND m.message_id=${messageId} AND json_extract(r.payload_json,'$.userMessageId')=${messageId}`;
  if (!attempts.length) return receipt ? ("uncertain" as const) : ("unsent" as const);
  if (
    attempts.some((row) =>
      ["queued", "preparing", "starting", "running", "waiting"].includes(row.status),
    )
  )
    return "pending" as const;
  if (
    attempts.some(
      (row) =>
        row.turn !== null &&
        isDeliveredProviderTurn({ ...(row.dropped === 1 && { promptDropped: true }) }),
    )
  )
    return "told" as const;
  return attempts.some(
    (row) =>
      row.turn === null &&
      row.handoff !== "pending" &&
      (row.handoff === "sent" || row.started !== null),
  )
    ? ("uncertain" as const)
    : ("retry" as const);
});

export const transferNews = Effect.fn("ThreadNewsStore.transfer")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  links: readonly ThreadPullRequestLink[],
  now: number,
) {
  const told = [
    ...(yield* sql<
      ThreadNewsTransfer["told"][number]
    >`SELECT subject,happening_key AS happeningKey,finished_at AS finishedAt
    FROM thread_news WHERE thread_id=${threadId} AND state='told'`),
  ];
  const waiting: Array<ThreadNewsTransfer["waiting"][number]> = [];
  for (const row of yield* openNews(sql, threadId)) {
    const { item, tries, nextTry } = row;
    const result =
      row.commandId && row.messageId
        ? yield* outcome(sql, threadId, row.commandId, row.messageId)
        : "unsent";
    if (result === "told") {
      told.push({ subject: item.subject, happeningKey: item.happeningKey, finishedAt: now });
    } else if (relevance(item, links) !== "stale") {
      waiting.push({
        item,
        tries,
        nextTry,
        uncertain: row.uncertain || result === "uncertain" || result === "pending",
      });
    }
  }
  return told.length || waiting.length ? { told, waiting } : undefined;
});
