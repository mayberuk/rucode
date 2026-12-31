import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  SendLaterContent,
  type SendLaterHoldReason,
  SendLaterError,
  type SendLaterList,
  type SendLaterMessage,
  type SendLaterMessageInput,
  type SendLaterScheduleInput,
  type SendLaterSubscribeInput,
  type SendLaterUpdateInput,
} from "@t3tools/contracts/sendLater";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as AttachmentClaims from "../orchestration-v2/AttachmentClaims.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

/** A message found this long past its time waits for a person. */
const LATE_AFTER_MS = Duration.toMillis(Duration.hours(1));
/** Timers stand still while a machine sleeps, so a long wait is re-read this often. */
const LONGEST_SLEEP_MS = Duration.toMillis(Duration.minutes(1));
const RETRY_AFTER = Duration.seconds(30);

const StoredMessage = Schema.fromJsonString(
  Schema.Struct({
    ...SendLaterContent.fields,
    creationSource: Schema.Literals(["web", "mobile"]),
  }),
);
const decodeStored = Schema.decodeUnknownEffect(StoredMessage);
const encodeStored = Schema.encodeEffect(StoredMessage);

interface Row {
  readonly messageId: MessageId;
  readonly threadId: ThreadId;
  readonly sendAt: number;
  readonly createdAt: number;
  readonly messageJson: string;
  readonly holdReason: SendLaterHoldReason | null;
  readonly holdDetail: string | null;
  readonly attempt: number;
}

/** A refused command id stays refused, so only a refusal moves a message to a new one. */
const commandIdOf = (row: Pick<Row, "messageId" | "attempt">) =>
  CommandId.make(`send-later:${row.messageId}${row.attempt === 0 ? "" : `:${row.attempt}`}`);

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const refuse = (reason: SendLaterError["reason"], detail: string) =>
  new SendLaterError({ reason, detail });
const gone = () => refuse("gone", "This message has already been sent or cancelled.");
const isSendLaterError = Schema.is(SendLaterError);

/** Reports an unexpected failure to the caller as a sentence, keeping the cause in the log. */
const orFail =
  (detail: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, SendLaterError, R> =>
    effect.pipe(
      Effect.tapError((error) =>
        isSendLaterError(error) ? Effect.void : Effect.logError(detail, { cause: error }),
      ),
      Effect.mapError((error) => (isSendLaterError(error) ? error : refuse("failed", detail))),
    );

const logged = <E, R>(effect: Effect.Effect<unknown, E, R>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logError("Send later failed", { cause }),
    ),
  );

export class SendLaterService extends Context.Service<
  SendLaterService,
  {
    readonly schedule: (input: SendLaterScheduleInput) => Effect.Effect<void, SendLaterError>;
    readonly update: (input: SendLaterUpdateInput) => Effect.Effect<void, SendLaterError>;
    readonly sendNow: (input: SendLaterMessageInput) => Effect.Effect<void, SendLaterError>;
    readonly cancel: (input: SendLaterMessageInput) => Effect.Effect<void, SendLaterError>;
    /** A person stopped the chat. Call before the stop is dispatched. */
    readonly holdStopped: (threadId: ThreadId) => Effect.Effect<void>;
    readonly subscribe: (
      input: SendLaterSubscribeInput,
    ) => Stream.Stream<SendLaterList, SendLaterError>;
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/sendLater/SendLaterService") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const intake = yield* Effect.context<
    | ThreadManagement.ThreadManagementService
    | ServerSettings.ServerSettingsService
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | DocumentText.DocumentText
  >();
  const locks = yield* KeyedLock.make<MessageId>();
  const changes = yield* PubSub.unbounded<ThreadId>();
  const wake = yield* Queue.sliding<void>(1);

  const columns = sql.literal(
    `message_id AS "messageId", thread_id AS "threadId", send_at AS "sendAt",
     created_at AS "createdAt", message_json AS "messageJson", hold_reason AS "holdReason",
     hold_detail AS "holdDetail", attempt`,
  );
  const threadRows = (threadId: ThreadId) =>
    sql<Row>`
      SELECT ${columns} FROM send_later_messages
      WHERE thread_id = ${threadId} ORDER BY send_at, created_at, message_id
    `;

  const changed = (threadId: ThreadId) =>
    PubSub.publish(changes, threadId).pipe(Effect.andThen(Queue.offer(wake, undefined)));

  const remove = Effect.fn("SendLaterService.remove")(function* (row: Row) {
    yield* sql`DELETE FROM send_later_messages WHERE message_id = ${row.messageId}`;
    yield* changed(row.threadId);
  });

  const receiptOf = (commandId: CommandId) =>
    threads.receiptOf?.(commandId) ??
    threads
      .hasAcceptedReceipt(commandId)
      .pipe(Effect.map((accepted) => (accepted ? "accepted" : "unknown")));

  /** The row of a message that has not gone out; one left by an accepted send is dropped here. */
  const current = Effect.fn("SendLaterService.current")(function* (messageId: MessageId) {
    const [row] = yield* sql<Row>`
      SELECT ${columns} FROM send_later_messages WHERE message_id = ${messageId}
    `;
    if (row === undefined) return null;
    if ((yield* receiptOf(commandIdOf(row))) !== "accepted") return row;
    yield* remove(row);
    return null;
  });

  const required = Effect.fn("SendLaterService.required")(function* (messageId: MessageId) {
    const row = yield* current(messageId);
    return row === null ? yield* gone() : row;
  });

  const threadState = Effect.fn("SendLaterService.threadState")(function* (threadId: ThreadId) {
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null || shell.deletedAt !== null) return "gone" as const;
    return shell.archivedAt === null ? ("open" as const) : ("archived" as const);
  });

  const requireEnabled = settings.getSettings.pipe(
    Effect.filterOrFail(
      (current) => current.sendLater,
      () => refuse("off", "Send later is turned off."),
    ),
  );

  const requireTime = Effect.fn("SendLaterService.requireTime")(function* (input: string) {
    const now = yield* DateTime.now;
    const time = Option.getOrUndefined(DateTime.make(input));
    if (time === undefined || DateTime.toEpochMillis(time) <= DateTime.toEpochMillis(now)) {
      return yield* refuse("time", "Pick a time in the future.");
    }
    if (DateTime.toEpochMillis(time) > DateTime.toEpochMillis(DateTime.add(now, { years: 1 }))) {
      return yield* refuse("time", "Pick a time within a year.");
    }
    return DateTime.toEpochMillis(time);
  });

  const attachmentPath = (attachment: ChatAttachment) =>
    resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });

  /** Copies pending uploads to the chat, out of reach of the sweep that deletes old uploads. */
  const claim = Effect.fn("SendLaterService.claim")(function* (
    threadId: ThreadId,
    content: SendLaterContent,
  ) {
    for (const attachment of content.attachments) {
      if (AttachmentClaims.attachmentIsPendingUpload(attachment)) continue;
      const path = attachmentPath(attachment);
      if (
        path === null ||
        !(yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)))
      ) {
        return yield* refuse("attachment", `Attachment '${attachment.name}' was not found.`);
      }
    }
    const claimed = yield* AttachmentClaims.claimPendingAttachments({
      threadId,
      attachments: content.attachments,
    }).pipe(
      Effect.provide(intake),
      Effect.mapError((error) => refuse("attachment", error.message)),
    );
    return {
      text: content.text,
      attachments: claimed.attachments,
      ...(content.context === undefined
        ? {}
        : {
            context: remapComposerContextAttachments(
              content.context,
              content.attachments,
              claimed.attachments,
            ),
          }),
      ...(content.modelSelection === undefined ? {} : { modelSelection: content.modelSelection }),
      claimedPaths: claimed.claimedPaths,
    };
  });

  /** Deletes files of a dropped message that no sent or waiting message of the chat still uses. */
  const release = Effect.fn("SendLaterService.release")(function* (
    threadId: ThreadId,
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    const segment = toSafeThreadAttachmentSegment(threadId);
    const own = attachments.filter(
      (attachment) => parseThreadSegmentFromAttachmentId(attachment.id) === segment,
    );
    if (own.length === 0) return;
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"]);
    const waiting = yield* Effect.forEach(yield* threadRows(threadId), (row) =>
      decodeStored(row.messageJson),
    );
    const used = new Set(
      [...messages, ...waiting].flatMap((message) =>
        message.attachments.map((attachment) => attachment.id),
      ),
    );
    yield* AttachmentClaims.releaseClaimedAttachments(
      own.flatMap((attachment) => {
        const path = used.has(attachment.id) ? null : attachmentPath(attachment);
        return path === null ? [] : [path];
      }),
    ).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
  });

  const discard = Effect.fn("SendLaterService.discard")(function* (row: Row) {
    yield* remove(row);
    yield* decodeStored(row.messageJson).pipe(
      Effect.flatMap((message) => release(row.threadId, message.attachments)),
      logged,
    );
  });

  const hold = Effect.fn("SendLaterService.hold")(function* (
    row: Pick<Row, "messageId" | "threadId">,
    reason: SendLaterHoldReason,
  ) {
    yield* sql`
      UPDATE send_later_messages SET hold_reason = ${reason}, hold_detail = NULL
      WHERE message_id = ${row.messageId} AND hold_reason IS NULL
    `;
    yield* changed(row.threadId);
  });

  /** Each under its lock, so a send already under way finishes before the caller goes on. */
  const holdAll = Effect.fn("SendLaterService.holdAll")(function* (
    reason: SendLaterHoldReason,
    threadId?: ThreadId,
  ) {
    const rows = yield* threadId === undefined
      ? sql<Row>`SELECT ${columns} FROM send_later_messages WHERE hold_reason IS NULL`
      : sql<Row>`
          SELECT ${columns} FROM send_later_messages
          WHERE hold_reason IS NULL AND thread_id = ${threadId}
        `;
    yield* Effect.forEach(rows, (row) => locks.withLock(row.messageId, hold(row, reason)), {
      concurrency: "unbounded",
      discard: true,
    });
  });

  /** Call with the message's lock held. */
  const dispatch = Effect.fn("SendLaterService.dispatch")(function* (row: Row) {
    const { creationSource, ...message } = yield* decodeStored(row.messageJson);
    const commandId = commandIdOf(row);
    const failure = yield* ThreadMessageIntake.dispatchCommand(
      {
        ...message,
        type: "message.dispatch",
        commandId,
        threadId: row.threadId,
        messageId: row.messageId,
        createdBy: "user",
        creationSource,
        dispatchMode: { type: "queue_after_active" },
        explicitQueue: true,
      },
      // Read only for a queued edit; the sign-out check ran when the message was scheduled.
      { managesProviders: false },
    ).pipe(
      Effect.provide(intake),
      Effect.as(null),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(cause),
      ),
    );
    if (failure === null) return yield* remove(row);
    const receipt = yield* receiptOf(commandId);
    if (receipt === "accepted") return yield* remove(row);
    yield* Effect.logWarning("A scheduled message was not sent", { cause: failure });
    const detail =
      userFacingDispatchErrorMessage(Cause.squash(failure))?.trim() ||
      "The message could not be sent.";
    yield* sql`
      UPDATE send_later_messages
      SET hold_reason = 'failed', hold_detail = ${detail},
          attempt = attempt + ${receipt === "rejected" ? 1 : 0}
      WHERE message_id = ${row.messageId}
    `;
    yield* changed(row.threadId);
    return yield* refuse("failed", detail);
  });

  const fire = Effect.fn("SendLaterService.fire")(function* (messageId: MessageId) {
    yield* locks.withLock(
      messageId,
      Effect.gen(function* () {
        const row = yield* current(messageId);
        const now = yield* Clock.currentTimeMillis;
        if (row === null || row.holdReason !== null || row.sendAt > now) return;
        const state = yield* threadState(row.threadId);
        if (state === "gone") return yield* discard(row);
        if (state === "archived") return yield* hold(row, "archived");
        if (now - row.sendAt > LATE_AFTER_MS) return yield* hold(row, "late");
        if (!(yield* settings.getSettings).sendLater) return yield* hold(row, "off");
        yield* dispatch(row).pipe(Effect.catchTags({ SendLaterError: () => Effect.void }));
      }),
    );
  });

  const step = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const waiting = yield* sql<Pick<Row, "messageId" | "sendAt">>`
      SELECT message_id AS "messageId", send_at AS "sendAt" FROM send_later_messages
      WHERE hold_reason IS NULL ORDER BY send_at, created_at, message_id
    `;
    const next = waiting[0];
    if (next === undefined) return yield* Queue.take(wake);
    if (next.sendAt > now) {
      return yield* Effect.race(
        Effect.sleep(Math.min(next.sendAt - now, LONGEST_SLEEP_MS)),
        Queue.take(wake),
      );
    }
    // One message that cannot be read must not keep the others from their time.
    const failed = yield* Effect.forEach(
      waiting.filter((row) => row.sendAt <= now),
      (row) =>
        fire(row.messageId).pipe(
          Effect.as(false),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logError("Send later failed", { cause }).pipe(Effect.as(true)),
          ),
        ),
    );
    if (failed.includes(true)) yield* Effect.sleep(RETRY_AFTER);
  });

  const clock = step.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logError("The send later clock failed", { cause }).pipe(
            Effect.andThen(Effect.sleep(RETRY_AFTER)),
          ),
    ),
    Effect.forever,
  );

  const drop = (messageId: MessageId) =>
    locks.withLock(
      messageId,
      current(messageId).pipe(Effect.flatMap((row) => (row === null ? Effect.void : discard(row)))),
    );

  /** What happened to chats while the server was not listening. */
  const catchUp = Effect.gen(function* () {
    const rows = yield* sql<Row>`SELECT ${columns} FROM send_later_messages`;
    yield* Effect.forEach(
      rows,
      (row) =>
        locks
          .withLock(
            row.messageId,
            Effect.gen(function* () {
              const waiting = yield* current(row.messageId);
              if (waiting === null) return;
              const state = yield* threadState(waiting.threadId);
              if (state === "gone") return yield* discard(waiting);
              if (state === "archived") yield* hold(waiting, "archived");
            }),
          )
          .pipe(logged),
      { discard: true },
    );
  });

  const start: SendLaterService["Service"]["start"] = Effect.gen(function* () {
    yield* forkParked(
      threads.streamReactorEvents("lifecycle").pipe(
        Stream.runForEach((event) => {
          if (event.type === "thread.archived") {
            return holdAll("archived", event.threadId).pipe(logged);
          }
          if (event.type !== "thread.deleted") return Effect.void;
          return threadRows(event.threadId).pipe(
            Effect.flatMap(Effect.forEach((row) => drop(row.messageId), { discard: true })),
            logged,
          );
        }),
        logged,
      ),
    );
    yield* forkParked(
      Effect.gen(function* () {
        const updates = yield* settings.subscribeChanges;
        yield* Stream.concat(Stream.fromEffect(settings.getSettings), updates).pipe(
          Stream.runForEach((next) => (next.sendLater ? Effect.void : holdAll("off").pipe(logged))),
        );
      }).pipe(Effect.scoped, logged),
    );
    yield* forkParked(catchUp.pipe(logged, Effect.andThen(clock)));
  });

  const schedule = Effect.fn("SendLaterService.schedule")(function* (
    input: SendLaterScheduleInput,
  ) {
    yield* locks.withLock(
      input.messageId,
      Effect.gen(function* () {
        if ((yield* current(input.messageId)) !== null) return;
        const state = yield* threadState(input.threadId);
        if (state === "gone") return yield* refuse("chat", "This chat no longer exists.");
        const sent = yield* threads.getMessagesById(input.threadId, [input.messageId]);
        if (sent.has(input.messageId)) return;
        yield* requireEnabled;
        const sendAt = yield* requireTime(input.sendAt);
        if (state === "archived") return yield* refuse("chat", "This chat is archived.");
        const { claimedPaths, ...content } = yield* claim(input.threadId, input);
        yield* Effect.gen(function* () {
          const messageJson = yield* encodeStored({
            ...content,
            creationSource: input.creationSource ?? "web",
          });
          yield* sql`
            INSERT INTO send_later_messages
              (message_id, thread_id, send_at, created_at, message_json)
            VALUES (
              ${input.messageId}, ${input.threadId}, ${sendAt},
              ${yield* Clock.currentTimeMillis}, ${messageJson}
            )
          `;
        }).pipe(
          Effect.onError(() =>
            AttachmentClaims.releaseClaimedAttachments(claimedPaths).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
            ),
          ),
        );
        yield* changed(input.threadId);
      }),
    );
  }, orFail("Could not schedule the message."));

  const update = Effect.fn("SendLaterService.update")(function* (input: SendLaterUpdateInput) {
    yield* locks.withLock(
      input.messageId,
      Effect.gen(function* () {
        const row = yield* required(input.messageId);
        let sendAt: number | undefined;
        if (input.sendAt !== undefined) {
          yield* requireEnabled;
          sendAt = yield* requireTime(input.sendAt);
        }
        const previous = yield* decodeStored(row.messageJson);
        let messageJson = row.messageJson;
        if (input.content !== undefined) {
          const { claimedPaths: _, ...content } = yield* claim(row.threadId, input.content);
          messageJson = yield* encodeStored({
            ...content,
            creationSource: previous.creationSource,
          });
        }
        yield* sql`
          UPDATE send_later_messages SET message_json = ${messageJson}
          WHERE message_id = ${row.messageId}
        `;
        if (sendAt !== undefined) {
          yield* sql`
            UPDATE send_later_messages
            SET send_at = ${sendAt}, hold_reason = NULL, hold_detail = NULL
            WHERE message_id = ${row.messageId}
          `;
        }
        yield* changed(row.threadId);
        if (input.content !== undefined) {
          yield* release(row.threadId, previous.attachments).pipe(logged);
        }
      }),
    );
  }, orFail("Could not change the message."));

  const sendNow = Effect.fn("SendLaterService.sendNow")(function* (input: SendLaterMessageInput) {
    yield* locks.withLock(
      input.messageId,
      Effect.gen(function* () {
        const row = yield* required(input.messageId);
        if ((yield* threadState(row.threadId)) === "gone") {
          yield* discard(row);
          return yield* refuse("chat", "This chat no longer exists.");
        }
        yield* dispatch(row);
      }),
    );
  }, orFail("Could not send the message."));

  const cancel = Effect.fn("SendLaterService.cancel")(function* (input: SendLaterMessageInput) {
    yield* locks.withLock(input.messageId, required(input.messageId).pipe(Effect.flatMap(discard)));
  }, orFail("Could not cancel the message."));

  const holdStopped = Effect.fn("SendLaterService.holdStopped")(function* (threadId: ThreadId) {
    yield* holdAll("stopped", threadId).pipe(logged);
  });

  const toMessage = Effect.fnUntraced(function* (row: Row) {
    const { creationSource: _, ...message } = yield* decodeStored(row.messageJson);
    return {
      ...message,
      messageId: row.messageId,
      threadId: row.threadId,
      sendAt: iso(row.sendAt),
      createdAt: iso(row.createdAt),
      held: row.holdReason === null ? null : { reason: row.holdReason, detail: row.holdDetail },
    } satisfies SendLaterMessage;
  });

  const list = (threadId: ThreadId) =>
    threadRows(threadId).pipe(
      Effect.flatMap(Effect.forEach(toMessage)),
      Effect.map((messages): SendLaterList => ({ messages })),
      orFail("Could not read the waiting messages."),
    );

  const subscribe: SendLaterService["Service"]["subscribe"] = ({ threadId }) =>
    Stream.unwrap(
      PubSub.subscribe(changes).pipe(
        Effect.map((subscription) =>
          Stream.concat(
            Stream.succeed(threadId),
            Stream.fromSubscription(subscription).pipe(Stream.filter((id) => id === threadId)),
          ).pipe(Stream.mapEffect(list)),
        ),
      ),
    );

  return SendLaterService.of({
    schedule,
    update,
    sendNow,
    cancel,
    holdStopped,
    subscribe,
    start,
  });
});

export const layer = Layer.effect(SendLaterService, make);
