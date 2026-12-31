import {
  IsoDateTime,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { CoordinatorError, type CoordinatorThreadRecord } from "@t3tools/contracts/coordinator";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import { lastAskedQuestions } from "../../../orchestration-v2/needsYouQuestions.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import {
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { coordinatorService, requireRole } from "./callerRole.ts";

const CoordinatorMessageKind = Schema.Literals([
  "answer",
  "directive",
  "heads-up",
  "stop",
  "pause",
]);
type CoordinatorMessageKind = typeof CoordinatorMessageKind.Type;

export const CoordinatorMessageInput = Schema.Struct({
  threadId: ThreadId,
  kind: CoordinatorMessageKind,
  text: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isMaxLength(4000)).annotate({
      description: "Required for answer, directive and heads-up.",
    }),
  ),
  requestId: Schema.optionalKey(
    RuntimeRequestId.annotate({
      description: "With answer: the pending question card to resolve.",
    }),
  ),
  answers: Schema.optionalKey(
    ProviderUserInputAnswers.annotate({
      description: "With requestId: answers keyed by question id.",
    }),
  ),
  reason: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isMaxLength(280)).annotate({
      description: "Required for stop and pause.",
    }),
  ),
  until: Schema.optionalKey(
    IsoDateTime.annotate({ description: "Required for pause: hold the thread until then." }),
  ),
});
export type CoordinatorMessageInput = typeof CoordinatorMessageInput.Type;

export const CoordinatorMessageResult = Schema.Struct({
  kind: CoordinatorMessageKind,
  delivery: Schema.Literals([
    "started",
    "steered",
    "queued",
    "batched",
    "answered-request",
    "stopped",
    "paused",
  ]),
  runId: Schema.NullOr(RunId),
  steerFellBack: Schema.Boolean,
});
export type CoordinatorMessageResult = typeof CoordinatorMessageResult.Type;

/** @public */
export const coordinatorMessageTool = Tool.make("coordinator_message", {
  description:
    "Message a thread you oversee. answer: reply to its question; pass requestId and answers to resolve a pending question card, where the first answer wins: a card already answered comes back already-answered. directive: steer it into its running turn now. heads-up: wait for its next turn. stop: stop its work. pause: interrupt it and hold it until `until`. stop and pause need a reason.",
  parameters: CoordinatorMessageInput,
  success: CoordinatorMessageResult,
  failure: Schema.Union([CoordinatorError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    OrchestratorMcpService.OrchestratorMcpService,
    Digest.Digest,
  ],
})
  .annotate(Tool.Title, "Message an overseen thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  // Loaded up front with the other tools a fresh coordinator session starts from.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const PREFIX = {
  answer: "Coordinator answer:",
  directive: "Coordinator directive (act on it now, then carry on):",
  "heads-up": "Coordinator heads-up (for your next step):",
} as const;

/** `Hold.reason` allows 200 UTF-16 code units, fewer than a message reason's 280. */
const HOLD_REASON_MAX = 200;
const RECENT_PERSON_MESSAGES = 50;

const truncateToCodeUnits = (text: string, max: number) => {
  if (text.length <= max) return text;
  const lastUnit = text.charCodeAt(max - 1);
  const end = lastUnit >= 0xd800 && lastUnit <= 0xdbff ? max - 1 : max;
  return text.slice(0, end);
};

const missing = (kind: CoordinatorMessageKind, field: string) =>
  new CoordinatorError({ reason: "call_card_invalid", detail: `${kind} needs ${field}` });

const required = <A>(value: A | undefined, kind: CoordinatorMessageKind, field: string) =>
  value === undefined ? Effect.fail(missing(kind, field)) : Effect.succeed(value);

const alreadyAnswered = (at: DateTime.Utc) =>
  new CoordinatorError({
    reason: "call_transition_refused",
    detail: `already-answered by other at ${DateTime.formatIso(at)}`,
  });

const requireOverseen = Effect.fn("CoordinatorMessage.requireOverseen")(function* (
  threads: ReadonlyArray<CoordinatorThreadRecord>,
  threadId: ThreadId,
  overseer: ThreadId,
) {
  const record = threads.find((candidate) => candidate.threadId === threadId);
  if (
    record === undefined ||
    record.link.overseerThreadId !== overseer ||
    record.link.releasedAt !== null
  ) {
    return yield* new CoordinatorError({ reason: "not_found", detail: "not-overseen" });
  }
  return record;
});

const encodeKeyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// The caller's active run is part of the key: a retry inside one turn replays the call, while the
// same words sent in a later turn are a new message.
const requestKey = Effect.fn("CoordinatorMessage.requestKey")(function* (
  activeRunId: RunId | null,
  input: CoordinatorMessageInput,
) {
  const digest = yield* Digest.Digest;
  const json = yield* encodeKeyJson([
    activeRunId,
    input.threadId,
    input.kind,
    input.text ?? null,
    input.requestId ?? null,
    input.answers ?? null,
    input.reason ?? null,
    input.until ?? null,
  ]).pipe(Effect.orDie);
  const hash = yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(json))
    .pipe(Effect.map(Hex.encode), Effect.orDie);
  return `coordinator-message:${hash}`;
});

const answerRequest = Effect.fn("CoordinatorMessage.answerRequest")(function* (
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  answers: ProviderUserInputAnswers,
) {
  const { threads, projection } = yield* readThread(threadId, ["runtimeRequests"]);
  const request = projection.runtimeRequests.find(
    (candidate) => candidate.id === requestId && candidate.kind === "user_input",
  );
  if (request === undefined) {
    return yield* new CoordinatorError({ reason: "not_found", detail: "request-not-found" });
  }
  if (request.status === "resolved" && request.resolvedAt !== null) {
    return yield* alreadyAnswered(request.resolvedAt);
  }
  if (request.status !== "pending") {
    return yield* new CoordinatorError({
      reason: "call_transition_refused",
      detail: `request-${request.status}`,
    });
  }
  yield* threads
    .dispatch({
      type: "runtime-request.respond",
      threadId: projection.thread.id,
      commandId: yield* newCommandId(),
      requestId,
      answers,
    })
    .pipe(Effect.mapError(dispatchFailure));
});

const personWroteSince = Effect.fn("CoordinatorMessage.personWroteSince")(function* (
  threadId: ThreadId,
  since: IsoDateTime,
) {
  const sinceMillis = Date.parse(since);
  const { projection } = yield* readThread(threadId, ["messages"], {
    messageRoles: ["user"],
    recentMessageLimit: RECENT_PERSON_MESSAGES,
  });
  return projection.messages.some(
    (message) =>
      message.role === "user" &&
      message.createdBy === "user" &&
      DateTime.toEpochMillis(message.createdAt) > sinceMillis,
  );
});

/** Sends the answer, then settles what it answers, since a thread the person started waits for them. */
const settlingQuestions = Effect.fn("CoordinatorMessage.settlingQuestions")(function* <A, E, R>(
  threadId: ThreadId,
  send: Effect.Effect<A, E, R>,
) {
  // Read first: the run this starts can ask something new.
  const { threads, projection } = yield* readThread(threadId, []);
  const settledQuestions = lastAskedQuestions(projection.thread);
  const sent = yield* send;
  if (settledQuestions.length === 0) return sent;
  yield* threads
    .dispatch({
      type: "thread.coordination.sync",
      threadId: projection.thread.id,
      commandId: yield* newCommandId(),
      overseenByThreadId: projection.thread.overseenByThreadId ?? null,
      followedByThreadId: projection.thread.followedByThreadId ?? null,
      waitingCalls: [],
      settledQuestions,
    })
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to settle the questions a coordinator answered", {
          threadId,
          cause,
        }),
      ),
    );
  return sent;
});

/** Sends, then quiets what would only tell the coordinator an answered question again. */
const closingWakes = Effect.fn("CoordinatorMessage.closingWakes")(function* <A, E, R>(
  threadId: ThreadId,
  send: Effect.Effect<A, E, R>,
) {
  const sentAt = yield* Clock.currentTimeMillis;
  const sent = yield* send;
  yield* Effect.gen(function* () {
    const service = yield* coordinatorService;
    const caller = yield* requireRole("coordinator");
    const { projection } = yield* readThread(threadId, ["runs", "runtimeRequests"]);
    yield* service.closeQuestions(caller, {
      threadId,
      sentAt,
      turns: projection.runs.map((run) => DateTime.toEpochMillis(run.requestedAt)),
      pendingCard: projection.runtimeRequests.some(
        (request) => request.kind === "user_input" && request.status === "pending",
      ),
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to quiet the wakes a coordinator message answered", {
        threadId,
        cause,
      }),
    ),
  );
  return sent;
});

type Message =
  | {
      readonly kind: "answer";
      readonly text: string;
      readonly request: {
        readonly requestId: RuntimeRequestId;
        readonly answers: ProviderUserInputAnswers;
      } | null;
    }
  | { readonly kind: "directive" | "heads-up"; readonly text: string }
  | { readonly kind: "stop"; readonly reason: string }
  | { readonly kind: "pause"; readonly reason: string; readonly until: IsoDateTime };

const validate = Effect.fn("CoordinatorMessage.validate")(function* (
  input: CoordinatorMessageInput,
) {
  const { kind } = input;
  switch (kind) {
    case "answer":
      return {
        kind,
        text: yield* required(input.text, kind, "text"),
        request:
          input.requestId === undefined
            ? null
            : {
                requestId: input.requestId,
                answers: yield* required(input.answers, kind, "answers with requestId"),
              },
      } satisfies Message;
    case "directive":
    case "heads-up":
      return { kind, text: yield* required(input.text, kind, "text") } satisfies Message;
    case "stop":
      return { kind, reason: yield* required(input.reason, kind, "reason") } satisfies Message;
    case "pause":
      return {
        kind,
        reason: yield* required(input.reason, kind, "reason"),
        until: yield* required(input.until, kind, "until"),
      } satisfies Message;
  }
});

/** Delivers one coordinator message to a thread it oversees. */
export const sendCoordinatorMessage = Effect.fn("CoordinatorMessage.send")(function* (
  input: CoordinatorMessageInput,
) {
  const caller = yield* requireRole("coordinator");
  const service = yield* coordinatorService;
  const snapshot = yield* service.snapshot(caller);
  const record = yield* requireOverseen(snapshot.threads, input.threadId, caller.threadId);
  const message: Message = yield* validate(input);

  const { threadId } = input;
  const { scope, caller: callerShell } = yield* readCaller();
  const key = yield* requestKey(callerShell?.activeRunId ?? null, input);
  const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
  const result = (
    delivery: CoordinatorMessageResult["delivery"],
    runId: RunId | null,
    steerFellBack = false,
  ): CoordinatorMessageResult => ({ kind: message.kind, delivery, runId, steerFellBack });
  const send = (
    prefixed: Extract<Message, { readonly text: string }>,
    mode: "auto" | "steer" | "queue",
    clientRequestId: string,
  ) =>
    mcp
      .sendToThread(scope, {
        threadId,
        message: `${PREFIX[prefixed.kind]}\n${prefixed.text}`,
        mode,
        clientRequestId,
      })
      .pipe(
        Effect.map((sent) =>
          result(
            sent.delivery === "restarted" ? "started" : sent.delivery,
            sent.runId ?? null,
            mode === "steer" && (sent.delivery === "started" || sent.delivery === "queued"),
          ),
        ),
      );

  const steerOrStart = Effect.fnUntraced(function* (
    prefixed: Extract<Message, { readonly text: string }>,
  ) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    // OrchestratorMcpService reports an open question and an archived thread with the same code.
    return yield* send(prefixed, "steer", key).pipe(
      Effect.catchIf(
        (failure) => failure.code === "thread_not_sendable",
        (failure) =>
          Effect.gen(function* () {
            const shell = yield* threads
              .getThreadShell(threadId)
              .pipe(Effect.mapError(unavailable));
            if (shell === null || shell.archivedAt !== null) return yield* failure;
            const sent = yield* send(prefixed, "auto", key);
            return { ...sent, steerFellBack: true };
          }),
      ),
    );
  });

  switch (message.kind) {
    case "answer": {
      if (message.request !== null) {
        yield* answerRequest(threadId, message.request.requestId, message.request.answers);
        return result("answered-request", null);
      }
      // An automatic send queues behind messages that already wait, while the asker holds its turn
      // open for this one.
      const needs = record.status.value?.needs ?? "nothing";
      const sending = needs === "nothing" ? send(message, "auto", key) : steerOrStart(message);
      // Questions asked since the report may be the person's to answer, so they stay listed.
      const wrote = yield* personWroteSince(threadId, record.status.observedAt);
      return yield* closingWakes(threadId, wrote ? sending : settlingQuestions(threadId, sending));
    }
    case "directive":
      return yield* closingWakes(threadId, steerOrStart(message));
    case "heads-up":
      return yield* send(message, "queue", key);
    case "stop": {
      const stopped = yield* mcp.interruptThread(scope, {
        threadId,
        stop: true,
        reason: message.reason,
        clientRequestId: key,
      });
      return result("stopped", stopped.runId);
    }
    case "pause": {
      const interrupted = yield* mcp.interruptThread(scope, {
        threadId,
        reason: message.reason,
        clientRequestId: key,
      });
      yield* service.setHold(caller, {
        threadId,
        until: message.until,
        reason: truncateToCodeUnits(message.reason, HOLD_REASON_MAX),
      });
      return result("paused", interrupted.runId);
    }
  }
});
