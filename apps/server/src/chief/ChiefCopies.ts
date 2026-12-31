import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ChiefCopyState,
  ChiefCopyUpdateResult,
  ChiefError,
  ChiefReceiveCopyParameters,
  ChiefReceiveCopyResult,
  ChiefStopCopyResult,
} from "@t3tools/contracts/chief";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { CHIEF_COPY_NOTES_MAX_LENGTH } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { chiefCopyContent, chiefCopyTarget } from "@t3tools/shared/chief/copy";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import {
  attachmentFileExtension,
  createPendingAttachmentId,
  parseAttachmentFileExtension,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { AgentMessageGate, type ChiefCopyGate } from "../coordinator/AgentMessageGate.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { AttachmentToolkit } from "../mcp/toolkits/attachment/tools.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { queuedRunsInDeliveryOrder } from "../orchestration-v2/QueuedRunOrder.ts";
import { cancelledBeforeStart } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as Peer from "../peer/PeerMcpClient.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import { isPersonsAct } from "../promises/personMessages.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { copyOf } from "./ChiefService.ts";
import { ChiefCopies, ChiefService, notAvailable } from "./services.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** An agent that is going to send notes does so as its first step. */
const NOTES_WAIT = 2 * MINUTE;
const RECHECK = MINUTE;
/** A limit or an error can pause Chief's turn; it may still answer when that turn goes on. */
const LATE_ANSWER = 24 * 60 * MINUTE;
const LAST_REPLY_CHARS = 2_000;
const ANSWER_CHARS = 40_000;
const CHIEF_RUN_WINDOW = 25;
const QUESTION_CHARS = 120;
const LINKED_CALL = "10 seconds";
const LINKED_UPLOAD = "2 minutes";
const limits = { runtimeMode: "full-access", interactionMode: "default" } as const;

type Sent = Store.CoordinatorRecord<"chief-copy">;
type Received = Store.CoordinatorRecord<"chief-copy-received">;

const receivedId = (from: EnvironmentId, messageId: MessageId) =>
  MessageId.make(`chief-copy:${from}:${messageId}`);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const failed = () => new ChiefError({ reason: "not-sent", detail: "Could not reach Chief." });
const isChiefError = Schema.is(ChiefError);
const orFailed = Effect.mapError((error: unknown) => (isChiefError(error) ? error : failed()));
const encodeCopy = Schema.encodeEffect(ChiefReceiveCopyParameters);
const NOT_SENT: ReadonlyArray<ChiefCopyState> = ["off", "offline", "outdated", "gone", "failed"];
type UserMessageItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;
const isLinkError = Schema.is(PeerLinkError);
const isCallFailure = Schema.is(OrchestratorMcpFailure);
const unsentState = (error: unknown): ChiefCopyState =>
  Peer.isPeerTransportFailure(error) || isLinkError(error) || Cause.isTimeoutError(error)
    ? "offline"
    : isCallFailure(error) && /^Tool '.*' not found$/u.test(error.message)
      ? "outdated"
      : "failed";

export const unavailable = ChiefCopies.of({
  change: notAvailable,
  receive: notAvailable,
  stop: notAvailable,
  update: notAvailable,
});

const make = Effect.gen(function* () {
  const store = yield* Store.CoordinatorStore;
  const chief = yield* ChiefService;
  const threads = yield* Threads.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const here = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const peers = Option.getOrUndefined(yield* Effect.serviceOption(Peer.PeerMcpClient));
  const links = Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks.PeerLinks));
  const http = Option.getOrUndefined(yield* Effect.serviceOption(HttpClient.HttpClient));
  const intake = yield* Effect.context<
    | Threads.ThreadManagementService
    | ServerSettings.ServerSettingsService
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | DocumentText.DocumentText
  >();
  const holder = yield* AgentMessageGate;
  /** Keyed by the message for what this server sent, by the copy for what it received. */
  const locks = yield* KeyedLock.make<string>();
  const signal = yield* Queue.sliding<void>(1);
  const wake = Queue.offer(signal, undefined).pipe(Effect.asVoid);
  const now = Effect.map(Clock.currentTimeMillis, iso);

  const sent = (messageId: MessageId) =>
    store.getRecord("chief-copy", messageId).pipe(Effect.map(Option.getOrNull));

  const setState = Effect.fn("ChiefCopies.setState")(function* (row: Sent, state: ChiefCopyState) {
    if (row.status === state) return row;
    const next: Sent = { ...row, status: state, updatedAt: yield* now };
    yield* store.putRecord(next);
    return next;
  });

  const callLinked = <S extends Schema.Decoder<unknown>>(
    environmentId: EnvironmentId,
    tool: string,
    input: Record<string, unknown>,
    success: S,
  ) =>
    peers === undefined
      ? Effect.fail(failed())
      : peers
          .call({ environmentId, tool, arguments: input, limits, success })
          .pipe(Effect.timeout(LINKED_CALL));

  /** Copies the files to where Chief's server takes uploads from, so it can keep its own. */
  const handOver = Effect.fn("ChiefCopies.handOver")(function* (
    attachments: ReadonlyArray<ChatAttachment>,
    to: EnvironmentId,
  ) {
    return yield* Effect.forEach(attachments, (attachment) =>
      Effect.gen(function* () {
        const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
        if (path === null) return yield* failed();
        if (to === here) {
          const extension =
            parseAttachmentFileExtension(attachment.id) ??
            (attachment.type === "file" ? attachmentFileExtension(attachment.name) : undefined);
          const copy = {
            ...attachment,
            id: createPendingAttachmentId(extension),
          } as ChatAttachment;
          const target = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment: copy,
          });
          if (target === null) return yield* failed();
          yield* fileSystem.copyFile(path, target);
          return copy;
        }
        if (!links || !http) return yield* failed();
        const prepared = yield* callLinked(
          to,
          AttachmentToolkit.tools.t3_attachment_prepare_upload.name,
          {
            upload: {
              type: attachment.type,
              name: attachment.name,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
            },
          },
          AttachmentToolkit.tools.t3_attachment_prepare_upload.successSchema,
        );
        const { url } = yield* links.resolve(to);
        const bytes = yield* fileSystem.readFile(path);
        const response = yield* http
          .execute(
            HttpClientRequest.post(`${url}${prepared.relativeUrl}`).pipe(
              HttpClientRequest.setBody(HttpBody.uint8Array(bytes, attachment.mimeType)),
            ),
          )
          .pipe(Effect.timeout(LINKED_UPLOAD));
        if (response.status !== 204) return yield* failed();
        return { ...attachment, id: prepared.attachmentId } as ChatAttachment;
      }),
    );
  });

  const replyOf = Effect.fn("ChiefCopies.replyOf")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    const records = yield* threads.getThreadRecords(
      threadId,
      ["messages", "turnItems", "providerTurns"],
      {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
        turnItemRunId: run.id,
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
        providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
      },
    );
    const { text, messageId } = subagentResultForRun(records, run);
    return messageId === null ? null : text;
  });

  const background = Effect.fn("ChiefCopies.background")(function* (
    threadId: ThreadId,
    written: string | null,
  ) {
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null) return { title: "", notes: written ?? "" };
    const project = yield* projects.getShell(shell.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const pullRequests = new Set([
      ...(shell.pullRequests ?? []).map(({ url }) => url),
      ...(shell.branchPullRequest ? [shell.branchPullRequest.url] : []),
    ]);
    const facts = [
      ...(project === undefined ? [] : [`Project: ${project.title}`]),
      ...(shell.branch === null ? [] : [`Branch: ${shell.branch}`]),
      ...[...pullRequests].slice(0, 5).map((url) => `Pull request: ${url}`),
    ].join("\n");
    const rest =
      written ??
      (yield* Effect.gen(function* () {
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
          latestRunLimit: 5,
        });
        const last = runs
          .filter((run) => run.status === "completed")
          .toSorted((a, b) => b.ordinal - a.ordinal)[0];
        const reply = last === undefined ? null : yield* replyOf(threadId, last);
        return reply === null
          ? ""
          : `Its last reply:\n${reply.slice(0, LAST_REPLY_CHARS)}${reply.length > LAST_REPLY_CHARS ? "…" : ""}`;
      }).pipe(Effect.orElseSucceed(() => "")));
    return {
      title: shell.title,
      notes: [facts, rest]
        .filter((part) => part !== "")
        .join("\n\n")
        .slice(0, CHIEF_COPY_NOTES_MAX_LENGTH),
    };
  });

  /** Where a copy has got to, following Chief's turn over a restart or a limit. */
  const progress = Effect.fn("ChiefCopies.progress")(function* (
    row: Pick<Received, "id" | "threadId">,
  ) {
    const threadId = row.threadId!;
    const messageId = MessageId.make(row.id);
    const [first] = (yield* threads.getThreadRecords(threadId, ["runs"], {
      runForMessageId: messageId,
    })).runs;
    let run = first;
    if (
      run !== undefined &&
      Threads.isTerminalRunStatus(run.status) &&
      run.status !== "completed"
    ) {
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
        latestRunLimit: CHIEF_RUN_WINDOW,
      });
      for (let next: OrchestrationV2Run | undefined = run; next !== undefined;) {
        run = next;
        const { id, ordinal }: OrchestrationV2Run = next;
        next = runs.find(
          (candidate) =>
            candidate.ordinal > ordinal &&
            (candidate.restartContinuationOfRunId === id ||
              candidate.usageLimitContinuationOfRunId === id ||
              candidate.manualContinuationOfRunId === id),
        );
      }
    }
    const state: ChiefCopyState =
      run === undefined
        ? "unanswered"
        : run.status === "queued"
          ? "queued"
          : run.status === "completed"
            ? "answered"
            : cancelledBeforeStart(run)
              ? "stopped"
              : Threads.isTerminalRunStatus(run.status)
                ? "unanswered"
                : "working";
    return { run, state };
  });

  /** The answer itself goes with an update, so nothing else may say that Chief answered. */
  const withoutAnswer = (state: ChiefCopyState) => (state === "answered" ? "working" : state);

  /** Ahead of what agents sent, behind what the person sent. */
  const goFirst = Effect.fn("ChiefCopies.goFirst")(function* (threadId: ThreadId, id: MessageId) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued", "cancelled"],
    });
    const queued = runs.filter((run) => run.status === "queued");
    const messages = yield* threads.getMessagesById(
      threadId,
      queued.map((run) => run.userMessageId),
    );
    const order = queuedRunsInDeliveryOrder({ runs, messages: [...messages.values()] });
    const at = order.findIndex((run) => run.userMessageId === id);
    const before = order.slice(0, Math.max(0, at)).find((run) => {
      const message = messages.get(run.userMessageId);
      return (
        message !== undefined &&
        !isPersonsAct(message) &&
        message.delegatedCompletion === undefined &&
        message.notification === undefined
      );
    });
    if (before === undefined) return;
    yield* threads.dispatch({
      type: "queued-run.reorder",
      commandId: CommandId.make(`${id}:first`),
      threadId,
      runId: order[at]!.id,
      beforeRunId: before.id,
    });
  });

  const received = (id: string) =>
    store.getRecord("chief-copy-received", id).pipe(Effect.map(Option.getOrNull));

  const receive: ChiefCopies["Service"]["receive"] = Effect.fn("ChiefCopies.receive")(function* (
    input: ChiefReceiveCopyParameters,
  ) {
    const { copiedFrom, text, attachments, creationSource } = input;
    const id = receivedId(copiedFrom.environmentId, copiedFrom.messageId);
    return yield* locks.withLock(
      id,
      Effect.gen(function* () {
        const known = yield* received(id);
        if (known?.threadId) {
          const { state } = yield* progress(known);
          return { state: withoutAnswer(state), threadId: known.threadId };
        }
        const current = yield* chief.current;
        if (current === null) return { state: "gone" as const };
        if (!current.on) {
          if (input.turnOn !== true) return { state: "off" as const };
          yield* chief.update({ on: true });
        }
        const { threadId } = current;
        for (let attempt = 0; ; attempt++) {
          const commandId = CommandId.make(attempt === 0 ? id : `${id}:${attempt}`);
          // A refused command id stays refused.
          if ((yield* threads.receiptOf?.(commandId) ?? Effect.succeed("none")) === "rejected")
            continue;
          yield* ThreadMessageIntake.dispatchCommand(
            {
              type: "message.dispatch",
              commandId,
              threadId,
              messageId: id,
              text,
              attachments,
              context: { version: 1, records: input.context.records, copiedFrom },
              createdBy: "user",
              creationSource,
              dispatchMode: { type: "queue_after_active" },
              explicitQueue: true,
            },
            { managesProviders: false },
          ).pipe(Effect.provide(intake));
          break;
        }
        yield* goFirst(threadId, id).pipe(
          Effect.catch((error) =>
            Effect.logWarning("A tagged message could not go first.", { error }),
          ),
        );
        const { state } = yield* progress({ id, threadId });
        const at = yield* now;
        const told = withoutAnswer(state);
        yield* store.putRecord({
          kind: "chief-copy-received",
          id,
          status: "open",
          threadId,
          createdAt: at,
          updatedAt: at,
          body: { from: copiedFrom.environmentId, messageId: copiedFrom.messageId, told },
        });
        yield* wake;
        return { state: told, threadId };
      }),
    );
  }, orFailed);

  const stop: ChiefCopies["Service"]["stop"] = Effect.fn("ChiefCopies.stop")(function* (
    messageId,
    from,
  ) {
    const row = yield* received(receivedId(from, messageId));
    if (row === null) return yield* notAvailable();
    const { run, state } = yield* progress(row);
    if (run === undefined || state !== "queued") return withoutAnswer(state);
    // Chief can start it in between; what then counts is where it has got to.
    yield* threads
      .dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`${row.id}:stop`),
        threadId: row.threadId!,
        runId: run.id,
      })
      .pipe(Effect.ignore({ log: "Warn" }));
    return withoutAnswer((yield* progress(row)).state);
  }, orFailed);

  /** The start of the message, only while another in the chat could be the one that was answered. */
  const questionOf = Effect.fn("ChiefCopies.questionOf")(function* (row: Sent) {
    const threadId = row.threadId!;
    const others = yield* store.listRecords({ kind: "chief-copy", threadId, limit: 10 });
    const several = others.some(
      ({ id, status, updatedAt }) =>
        id !== row.id && status !== "stopped" && updatedAt >= row.createdAt,
    );
    if (!several) return {};
    const id = MessageId.make(row.id);
    const message = (yield* threads.getMessagesById(threadId, [id])).get(id);
    if (message === undefined) return {};
    const words = chiefCopyContent(message)
      .text.replaceAll(/[\s\u2060]+/gu, " ")
      .trim();
    return {
      question: words.length > QUESTION_CHARS ? `${words.slice(0, QUESTION_CHARS)}…` : words,
    };
  });

  const sendAnswer = Effect.fn("ChiefCopies.sendAnswer")(function* (row: Sent, answer: string) {
    const threadId = row.threadId!;
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null || shell.deletedAt !== null) return;
    const id = `chief-copy-answer:${row.id}`;
    const chiefAnswers = { messageId: MessageId.make(row.id), ...(yield* questionOf(row)) };
    for (let attempt = 0; ; attempt++) {
      const commandId = CommandId.make(attempt === 0 ? id : `${id}:${attempt}`);
      if ((yield* threads.receiptOf?.(commandId) ?? Effect.succeed("none")) === "rejected")
        continue;
      yield* threads.sendToThread({
        projectId: shell.projectId,
        threadId,
        commandId,
        messageId: MessageId.make(id),
        text: answer.slice(0, ANSWER_CHARS),
        context: { version: 1, records: [], chiefAnswers },
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "server",
        ...(row.body.chief.environmentId === here
          ? { senderThreadId: row.body.chief.threadId }
          : { linkedSender: { ...row.body.chief, title: "Chief" } }),
      });
      return;
    }
  });

  const update: ChiefCopies["Service"]["update"] = Effect.fn("ChiefCopies.update")(function* (
    { messageId, state, answer },
    by,
  ) {
    yield* locks.withLock(
      messageId,
      Effect.gen(function* () {
        const row = yield* sent(messageId);
        if (row === null || row.body.chief.environmentId !== by) return yield* notAvailable();
        if (row.status === "answered") return;
        if (state === "answered") {
          if (answer === undefined) return yield* failed();
          yield* sendAnswer(row, answer);
        }
        yield* setState(row, state);
      }),
    );
  }, orFailed);

  /** Tells the sending server what became of a copy, until that server took the last of it. */
  const follow = Effect.fn("ChiefCopies.follow")(function* (id: string) {
    const row = yield* received(id);
    if (row?.status !== "open") return;
    const expired = (yield* Clock.currentTimeMillis) - Date.parse(row.createdAt) > LATE_ANSWER;
    const close = store.putRecord({ ...row, status: "closed", updatedAt: yield* now });
    yield* Effect.gen(function* () {
      const { run, state: reached } = yield* progress(row);
      const answer = run && reached === "answered" ? yield* replyOf(row.threadId!, run) : null;
      const state = reached === "answered" && answer === null ? "unanswered" : reached;
      const { from, messageId, told } = row.body;
      if (state !== told) {
        const news = { messageId, state, ...(answer === null ? {} : { answer }) };
        yield* from === here
          ? update(news, here)
          : callLinked(from, "chief_update_copy", news, ChiefCopyUpdateResult);
      }
      const over = state === "answered" || state === "stopped" || expired;
      if (state === told && !over) return;
      yield* store.putRecord({
        ...row,
        status: over ? "closed" : "open",
        updatedAt: yield* now,
        body: { ...row.body, told: state },
      });
    }).pipe(Effect.tapError(() => (expired ? close : Effect.void)));
  });

  /** Call with the message's lock held. */
  const deliver = Effect.fn("ChiefCopies.deliver")(function* (row: Sent, turnOn: boolean) {
    const threadId = row.threadId!;
    const messageId = MessageId.make(row.id);
    const to = row.body.chief.environmentId;
    const state = yield* Effect.gen(function* () {
      const message = (yield* threads.getMessagesById(threadId, [messageId])).get(messageId);
      if (message === undefined) return "failed" as const;
      const files = message.attachments.filter(({ type }) => type === "image" || type === "file");
      const [{ title, notes }, attachments] = yield* Effect.all([
        background(threadId, row.body.notes),
        handOver(files, to),
      ]);
      const { text, records } = chiefCopyContent(message);
      const input: ChiefReceiveCopyParameters = {
        copiedFrom: {
          environmentId: here,
          threadId,
          messageId,
          title,
          notes,
          notesByAgent: row.body.notes !== null,
        },
        text,
        context: remapComposerContextAttachments({ version: 1, records }, files, attachments)!,
        attachments,
        creationSource: message.creationSource === "mobile" ? "mobile" : "web",
        ...(turnOn ? { turnOn } : {}),
      };
      const result =
        to === here
          ? yield* receive(input)
          : yield* callLinked(
              to,
              "chief_receive_copy",
              yield* encodeCopy(input),
              ChiefReceiveCopyResult,
            );
      return result.state;
    }).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        return Effect.logWarning("A tagged message did not reach Chief.", { cause }).pipe(
          Effect.as(unsentState(Cause.squash(cause))),
        );
      }),
    );
    return yield* setState(row, state);
  });

  const change: ChiefCopies["Service"]["change"] = Effect.fn("ChiefCopies.change")(function* ({
    messageId,
    action,
    turnOn,
  }) {
    return yield* locks.withLock(
      messageId,
      Effect.gen(function* () {
        const row = yield* sent(messageId);
        if (row === null)
          return yield* new ChiefError({
            reason: "not-found",
            detail: "This message was not sent to Chief.",
          });
        const state = row.status as ChiefCopyState;
        if (action === "send")
          return copyOf(NOT_SENT.includes(state) ? yield* deliver(row, turnOn === true) : row);
        if (state === "preparing") return copyOf(yield* setState(row, "stopped"));
        if (state !== "queued") return copyOf(row);
        const { environmentId } = row.body.chief;
        const next =
          environmentId === here
            ? yield* stop(messageId, here)
            : (yield* callLinked(
                environmentId,
                "chief_stop_copy",
                { messageId },
                ChiefStopCopyResult,
              )).state;
        return copyOf(yield* setState(row, next));
      }),
    );
  }, orFailed);

  const notes: ChiefCopyGate["notes"] = Effect.fn("ChiefCopies.notes")(
    function* ({ threadId, chief: to, text }) {
      const rows = yield* store.listRecords({
        kind: "chief-copy",
        status: "preparing",
        threadId,
        limit: -1,
      });
      let taken: MessageId | null = null;
      for (const { id, body } of rows) {
        if (body.chief.threadId !== to.threadId || body.chief.environmentId !== to.environmentId)
          continue;
        const messageId = MessageId.make(id);
        const kept = yield* locks.withLock(
          messageId,
          Effect.gen(function* () {
            const row = yield* sent(messageId);
            if (row?.status !== "preparing") return false;
            yield* store.putRecord({
              ...row,
              updatedAt: yield* now,
              body: { ...row.body, notes: text },
            });
            return true;
          }),
        );
        if (kept) taken = receivedId(here, messageId);
      }
      if (taken !== null) yield* wake;
      return taken;
    },
    Effect.catch((error) =>
      Effect.logWarning("A chat's notes for Chief went as a message.", { error }).pipe(
        Effect.as(null),
      ),
    ),
  );

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const previous = holder.copies;
      holder.copies = { notes };
      return previous;
    }),
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) delete holder.copies;
        else holder.copies = previous;
      }),
  );

  /** The item exists once the chat's agent has the message, so a queued or withdrawn one waits. */
  const notice = Effect.fn("ChiefCopies.notice")(function* (item: UserMessageItem) {
    const target = chiefCopyTarget(item);
    if (target === null || item.runId === null) return;
    const { threadId, messageId, runId } = item;
    if (target.threadId === threadId && target.environmentId === here) return;
    const message = (yield* threads.getMessagesById(threadId, [messageId])).get(messageId);
    if (message === undefined || !isPersonsAct(message)) return;
    const [run] = (yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] })).runs;
    const time = yield* Clock.currentTimeMillis;
    if (
      run === undefined ||
      run.status === "queued" ||
      // An imported chat repeats its old messages.
      (run.completedAt !== null && DateTime.toEpochMillis(run.completedAt) < time - MINUTE)
    )
      return;
    yield* locks.withLock(
      messageId,
      Effect.gen(function* () {
        if ((yield* sent(messageId)) !== null) return;
        yield* store.putRecord({
          kind: "chief-copy",
          id: messageId,
          status: "preparing",
          threadId,
          createdAt: iso(time),
          updatedAt: iso(time),
          body: {
            chief: { environmentId: target.environmentId, threadId: target.threadId },
            runId,
            notes: null,
          },
        });
      }),
    );
    yield* wake;
  });

  const running = yield* FiberSet.make<void>();
  const busy = new Map<string, boolean>();
  /** One at a time for each copy, and once more when something happened meanwhile. */
  const start = <E>(id: string, effect: Effect.Effect<unknown, E>) => {
    if (busy.has(id)) return Effect.sync(() => busy.set(id, true));
    busy.set(id, false);
    return FiberSet.run(
      running,
      effect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("A message for Chief could not go on.", { cause }),
        ),
        Effect.ensuring(
          Effect.suspend(() => {
            const again = busy.get(id) === true;
            busy.delete(id);
            return again ? wake : Effect.void;
          }),
        ),
      ),
    );
  };

  const ended = ({ threadId, body }: Sent) =>
    threads.getThreadRecords(threadId!, ["runs"], { runIds: [body.runId] }).pipe(
      Effect.map(({ runs: [run] }) => run === undefined || Threads.isTerminalRunStatus(run.status)),
      Effect.orElseSucceed(() => true),
    );

  let watched: ReadonlySet<ThreadId> = new Set();
  const step = Effect.gen(function* () {
    const preparing = yield* store.listRecords({
      kind: "chief-copy",
      status: "preparing",
      limit: -1,
      skipUnreadable: true,
    });
    const open = yield* store.listRecords({
      kind: "chief-copy-received",
      status: "open",
      limit: -1,
      skipUnreadable: true,
    });
    watched = new Set([...preparing, ...open].map((row) => row.threadId!));
    const time = yield* Clock.currentTimeMillis;
    let next = open.length === 0 ? Infinity : time + RECHECK;
    for (const row of preparing) {
      const deadline = Date.parse(row.createdAt) + NOTES_WAIT;
      if (row.body.notes === null && deadline > time && !(yield* ended(row))) {
        next = Math.min(next, deadline);
        continue;
      }
      const messageId = MessageId.make(row.id);
      yield* start(
        row.id,
        locks.withLock(
          messageId,
          Effect.gen(function* () {
            const current = yield* sent(messageId);
            if (current?.status === "preparing") yield* deliver(current, false);
          }),
        ),
      );
    }
    for (const { id } of open) yield* start(id, follow(id));
    return next;
  });

  yield* forkParked(
    threads.streamReactorEvents("withTurnItems").pipe(
      Stream.retry(Schedule.spaced("1 minute")),
      Stream.runForEach((event) => {
        if (event.type === "run.updated") return watched.has(event.threadId) ? wake : Effect.void;
        if (event.type !== "turn-item.updated" || event.payload.type !== "user_message")
          return Effect.void;
        return notice(event.payload).pipe(
          Effect.catch((error) =>
            Effect.logError("A message that tagged Chief was not copied.", { error }),
          ),
        );
      }),
    ),
  );
  yield* forkParked(
    Effect.forever(
      Effect.gen(function* () {
        const next = yield* step.pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not read the messages for Chief.", { error }).pipe(
              Effect.andThen(Clock.currentTimeMillis),
              Effect.map((time) => time + RECHECK),
            ),
          ),
        );
        if (!Number.isFinite(next)) return yield* Queue.take(signal);
        yield* Queue.take(signal).pipe(
          Effect.timeoutOption(Math.max(0, next - (yield* Clock.currentTimeMillis))),
        );
      }),
    ),
  );
  yield* forkParked(
    Effect.gen(function* () {
      const updatedBefore = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { days: 30 }),
      );
      for (const kind of ["chief-copy", "chief-copy-received"] as const)
        for (const { id } of yield* store.listRecords({
          kind,
          updatedBefore,
          limit: -1,
          skipUnreadable: true,
        }))
          yield* store.removeRecord(kind, id);
    }).pipe(
      Effect.catch((error) => Effect.logWarning("Could not clear old copies.", { error })),
      Effect.repeat(Schedule.spaced("1 day")),
    ),
  );

  return ChiefCopies.of({ change, receive, stop, update });
});

export const layer = Layer.effect(ChiefCopies, make);
