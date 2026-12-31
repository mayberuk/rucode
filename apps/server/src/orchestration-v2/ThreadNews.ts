import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { pullRequestWatchMessage } from "./pullRequestWatch.ts";
import { isTerminalRunStatus } from "./ThreadManagementService.ts";
import { openNews, outcome, relevance, stoppedByPerson } from "./ThreadNewsStore.ts";

const encodeRowIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Number)));
const encodeThreadIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ThreadId)));
const decodeLinks = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ThreadPullRequestLink)),
);

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* Orchestrator.OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;
  const locks = yield* KeyedLock.make<ThreadId>();

  const release = Effect.fn("ThreadNews.release")(function* (
    commandId: CommandId,
    busy: boolean,
    uncertain = false,
  ) {
    yield* sql`UPDATE thread_news SET state='waiting',command_id=NULL,message_id=NULL,
      tries=MAX(0,tries-${Number(busy)}), next_try=CASE WHEN ${Number(busy)} THEN 0 ELSE next_try END,
      uncertain=MAX(uncertain,${Number(uncertain)}) WHERE command_id=${commandId} AND state='sent'`;
  });

  const claim = Effect.fn("ThreadNews.claim")(function* (threadId: ThreadId, now: number) {
    const [thread] = yield* sql<{ links: string; busy: number; stopped: number }>`
      SELECT COALESCE(json_extract(payload_json,'$.pullRequests'),'[]') AS links,
        EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id=${threadId}
          AND r.status IN ('preparing','queued','starting','running','waiting')) AS busy,
        ${stoppedByPerson(sql, threadId)} AS stopped
      FROM orchestration_v2_projection_threads WHERE thread_id=${threadId}
        AND archived_at IS NULL AND deleted_at IS NULL AND json_extract(payload_json,'$.settledAt') IS NULL
        AND json_extract(payload_json,'$.settledOverride') IS NOT 'settled'
        AND COALESCE(json_extract(payload_json,'$.handoff.state'),'') NOT IN ('departing','departed')`;
    if (!thread) return;
    let rows = yield* openNews(sql, threadId);
    const sent = rows.find((row) => row.state === "sent");
    const links = yield* decodeLinks(thread.links);
    if (sent?.commandId && sent.messageId) {
      const { commandId, messageId } = sent;
      const result = yield* outcome(sql, threadId, commandId, messageId);
      if (result === "pending") return;
      if (result === "told") {
        yield* sql`UPDATE thread_news SET state='told',finished_at=${now}
          WHERE state='sent' AND command_id=${commandId}`;
      } else if (result === "unsent") {
        const batch = rows.filter((row) => row.commandId === commandId);
        if (
          !thread.busy &&
          !thread.stopped &&
          batch.every((row) => relevance(row.item, links) === "current")
        ) {
          return {
            commandId,
            messageId,
            items: batch.map((row) => row.item),
            uncertain: batch.some((row) => row.uncertain),
          };
        }
        yield* release(commandId, true);
      } else {
        yield* release(commandId, false, result === "uncertain");
      }
      rows = yield* openNews(sql, threadId);
    }
    if (thread.busy) return;
    const ready = rows.filter((row) => row.state === "waiting" && row.nextTry <= now);
    // Each finished list names every check, so only the newest one waiting is worth telling.
    const lastFinished = new Map(
      rows.flatMap((row) =>
        row.state === "waiting" && row.item.detail.kind === "checks-finished"
          ? [[row.item.subject, row.id] as const]
          : [],
      ),
    );
    const isStale = (row: (typeof rows)[number]) =>
      relevance(row.item, links) === "stale" ||
      (row.item.detail.kind === "checks-finished" && lastFinished.get(row.item.subject) !== row.id);
    const stale = ready.filter(isStale);
    if (stale.length)
      yield* sql`UPDATE thread_news SET state='dropped',finished_at=${now}
      WHERE id IN (SELECT value FROM json_each(${encodeRowIds(stale.map((row) => row.id))}))`;
    if (thread.stopped) return;
    let batch = ready.filter((row) => !isStale(row) && relevance(row.item, links) === "current");
    if (!batch.length) return;
    while (
      batch.length > 1 &&
      pullRequestWatchMessage(
        batch.map((row) => row.item),
        true,
      ).text.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
    ) {
      batch = batch.slice(0, Math.ceil(batch.length / 2));
    }
    const uuid = yield* random.uuidV4();
    const commandId = CommandId.make(`server:thread-news:${uuid}`);
    const messageId = MessageId.make(`message:pr-watch:${uuid}`);
    yield* sql`UPDATE thread_news SET state='sent',message_id=${messageId},command_id=${commandId},
      tries=tries+1,next_try=${now}+CASE WHEN tries>=2 THEN 3600000 ELSE 60000 END
      WHERE state='waiting' AND id IN (SELECT value FROM json_each(${encodeRowIds(batch.map((row) => row.id))}))`;
    return {
      commandId,
      messageId,
      items: batch.map((row) => row.item),
      uncertain: batch.some((row) => row.uncertain),
    };
  });

  const deliver = Effect.fn("ThreadNews.deliver")(
    function* (threadId: ThreadId) {
      const idleSince = yield* DateTime.now;
      const batch = yield* sql.withTransaction(claim(threadId, DateTime.toEpochMillis(idleSince)));
      if (!batch) return;
      const { commandId, messageId, items, uncertain } = batch;
      yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId,
          ...pullRequestWatchMessage(items, uncertain),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.provideService(Orchestrator.OnlyIfIdleSince, idleSince),
          Effect.provideService(Orchestrator.NewsClaim, items),
          Effect.catchTags({ OrchestratorThreadRunActiveError: () => release(commandId, true) }),
          Effect.catch((error) =>
            Effect.logWarning("Thread news dispatch will retry", { threadId, error: error._tag }),
          ),
        );
    },
    (effect, threadId) =>
      locks
        .withLock(threadId, effect)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not deliver thread news", { threadId, cause }),
          ),
        ),
  );

  const drain = Effect.fn("ThreadNews.drain")(
    function* (threadId?: ThreadId) {
      const now = yield* Clock.currentTimeMillis;
      const threads = yield* sql<{ thread_id: ThreadId }>`SELECT DISTINCT thread_id FROM thread_news
      WHERE state IN ('waiting','sent') AND (state='sent' OR next_try<=${now}) ${threadId === undefined ? sql`` : sql`AND thread_id=${threadId}`}`;
      yield* Effect.forEach(threads, (row) => deliver(row.thread_id), {
        concurrency: 4,
        discard: true,
      });
    },
    (effect, _threadId?: ThreadId) =>
      effect.pipe(
        Effect.catchCause((cause) => Effect.logWarning("Could not read pending news", { cause })),
      ),
  );

  const start = Effect.fn("ThreadNews.start")(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
        event.type === "run.updated" && isTerminalRunStatus(event.payload.status)
          ? drain(event.threadId)
          : Effect.void,
      ),
    );
    yield* forkParked(drain().pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid));
    yield* forkParked(
      Clock.currentTimeMillis.pipe(
        Effect.flatMap(
          (now) => sql`DELETE FROM thread_news WHERE finished_at < ${now - 90 * 86400000}`,
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not expire old thread news", { cause }),
        ),
        Effect.repeat(Schedule.spaced("1 day")),
        Effect.asVoid,
      ),
    );
  });
  const stopped = Effect.fn("ThreadNews.stopped")(function* (ids: readonly ThreadId[]) {
    if (!ids.length) return new Set<ThreadId>();
    const rows = yield* sql<{
      threadId: ThreadId;
    }>`SELECT watched.value AS threadId FROM json_each(${encodeThreadIds(ids)}) watched
      WHERE ${stoppedByPerson(sql, sql`watched.value`)}`;
    return new Set(rows.map((row) => row.threadId));
  });
  return { start, drain, stopped };
});
