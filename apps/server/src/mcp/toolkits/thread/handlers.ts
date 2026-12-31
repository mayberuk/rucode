import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";
import { truncate } from "@t3tools/shared/String";

import {
  type CommandId,
  MessageId,
  type RuntimeRequestId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadProjection,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import {
  INDEFINITE_SNOOZE_UNTIL,
  SIDEBAR_PROFILE_TAG_PREFIX,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";
import { isQuestionDismissedTag, questionDismissedTag } from "@t3tools/shared/questionDismissal";

import * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import {
  CALL_KEY,
  REPEAT_OPEN_QUESTIONS,
  TAKEN_OVER_NOTE,
} from "../../../orchestration-v2/needsYouQuestions.ts";
import { checkAccountRequest } from "../../../accounts/switching/accountRequest.ts";
import { AccountTurnPlannerSlot } from "../../../accounts/switching/AccountTurnPlanner.ts";
import {
  accountChoiceActor,
  accountChoiceFailure,
  resolveAccountChoice,
} from "../../OrchestratorMcpService.ts";
import { addOwnerCauses } from "../../../accounts/AccountOwnerCheck.ts";
import { UNKNOWN_CAUSE } from "../../../accounts/AccountOwnerCheckService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { ThreadToolkit } from "./tools.ts";

function cutQueuedText(text: string, limit: number) {
  const kept = graphemePrefixByCodePoints(text, limit);
  return { text: kept, truncated: kept.length < text.length };
}

export function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  return { queuedRunId: run.id, ...cutQueuedText(message.text, limit) };
}
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

const replaceTag = Effect.fn("mcp.replaceThreadTag")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "dispatch">,
  thread: OrchestrationV2ThreadProjection["thread"],
  tag: string,
  isSameKind: (tag: string) => boolean,
) {
  const set = Effect.fnUntraced(function* (tag: string, tagged: boolean) {
    const commandId = yield* newCommandId();
    return yield* threads
      .dispatch({ type: "thread.tag.set", commandId, threadId: thread.id, tag, tagged })
      .pipe(Effect.mapError(dispatchFailure));
  });
  // Set before clearing, so a failure part way never leaves the thread without one.
  let { sequence } = yield* set(tag, true);
  for (const other of thread.tags ?? []) {
    if (other !== tag && isSameKind(other)) ({ sequence } = yield* set(other, false));
  }
  return { sequence };
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const decodeQuotedQuestionId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

function unwrapQuotedQuestionId(key: string, questionIds: ReadonlySet<string>): string | undefined {
  if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) return undefined;
  const parsed = decodeQuotedQuestionId(key);
  if (Option.isSome(parsed) && questionIds.has(parsed.value)) {
    return parsed.value;
  }
  const stripped = key.slice(1, -1);
  return questionIds.has(stripped) ? stripped : undefined;
}

/**
 * Some MCP tool-call harnesses (such as Antigravity/Gemini) wrap non-identifier object keys
 * like `"0"` or full-sentence question IDs in literal double quotes (`"\"0\""`).
 * When a key does not match a pending question ID directly, unwrap one pair of quotes if doing so
 * unambiguously matches a question ID not already answered directly.
 */
export function normalizeAnswerKeys(
  answers: ProviderUserInputAnswers,
  questionIds: ReadonlySet<string>,
): ProviderUserInputAnswers {
  const remapped = new Map<string, string>();
  const targetCounts = new Map<string, number>();

  for (const key of Object.keys(answers)) {
    if (questionIds.has(key)) continue;
    const unwrapped = unwrapQuotedQuestionId(key, questionIds);
    if (unwrapped === undefined || Object.hasOwn(answers, unwrapped)) continue;
    remapped.set(key, unwrapped);
    targetCounts.set(unwrapped, (targetCounts.get(unwrapped) ?? 0) + 1);
  }

  if (remapped.size === 0) return answers;

  let changed = false;
  const normalized = Object.fromEntries(
    Object.entries(answers).map(([key, value]) => {
      const target = remapped.get(key);
      if (target !== undefined && targetCounts.get(target) === 1) {
        changed = true;
        return [target, value] as const;
      }
      return [key, value] as const;
    }),
  );
  return changed ? normalized : answers;
}

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"], {
    turnItemRequestIds: [input.requestId],
  });
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const words = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/** Who may take `thread`'s question over: Chief, or the coordinator that oversees it. */
const takerOf = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (
    McpInvocationContext.isChief(scope, scope.chiefThreadId) ||
    scope.client?.senderChief === true
  )
    return "Chief";
  if (
    scope.thread !== undefined &&
    scope.thread.subagent !== true &&
    scope.coordinatorRole === "coordinator" &&
    thread.overseenByThreadId === scope.thread.threadId
  )
    return "Your coordinator";
  const sender = scope.client?.senderThread;
  if (sender !== undefined && scope.client?.senderCoordinates === true) {
    const coordinator = yield* Effect.serviceOption(CoordinatorService.CoordinatorService);
    const oversight = Option.isNone(coordinator)
      ? null
      : yield* coordinator.value
          .remoteOversightOf(thread.id)
          .pipe(Effect.orElseSucceed(() => null));
    if (oversight?.releasedAt === null && oversight.environmentId === sender.environmentId)
      return "Your coordinator";
  }
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Only Chief or the coordinator that oversees a thread may take its question over.",
  });
});

/**
 * Takes a written question off the thread that asked. The thread is told it was not answered, and
 * may ask it again. The note carries no sender, or it would settle the thread's other questions.
 */
const dismissWritten = Effect.fnUntraced(function* (input: {
  threadId: ThreadId;
  question: string;
  reason: string;
}) {
  const { threadId } = input;
  const wanted = words(input.question);
  const reason = input.reason.trim();
  const { threads, projection } = yield* readThread(threadId, []);
  const taker = yield* takerOf(projection.thread);
  const written = (projection.thread.openQuestions ?? []).filter(
    ({ key }) => !key.startsWith(CALL_KEY),
  );
  const matches = written.filter(
    ({ text, summary }) => wanted !== "" && words(text ?? summary).includes(wanted),
  );
  const [match, ...others] = matches;
  if (match === undefined || others.length > 0)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        written.length === 0
          ? "That thread has no written question."
          : `\`question\` must match one of its questions: ${written.map(({ summary }) => `"${summary}"`).join("; ")}`,
    });
  // Told first: a question must not leave a thread that never hears of it.
  const askedAt = DateTime.toEpochMillis(match.firstAskedAt);
  yield* threads
    .dispatch({
      type: "message.dispatch",
      commandId: yield* newCommandId(),
      threadId: projection.thread.id,
      messageId: MessageId.make(`${TAKEN_OVER_NOTE}${threadId}:${match.key}:${askedAt}`),
      text: [
        `${taker} took over your question "${truncate(match.text ?? match.summary, 300)}". Reason: ${truncate(reason, 300)}`,
        "It was not answered and nobody said yes: do not act as if the person had. Ask it again only if you still need it and nobody else is asking it.",
        REPEAT_OPEN_QUESTIONS,
      ].join("\n"),
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    })
    .pipe(Effect.mapError(dispatchFailure));
  const result = yield* threads
    .dispatch({
      type: "thread.question.dismiss",
      commandId: yield* newCommandId(),
      threadId: projection.thread.id,
      questionKey: match.key,
      takenOver: true,
    })
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

// The tool is hidden while the setting is off. A call that still arrives is refused here too.
const threadGroupsOn = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.threadGroups === true
      ? Effect.void
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Thread groups is off on this machine. The user can turn it on in its Settings → Labs.",
          }),
        ),
  ),
);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus:
          task.lastRunStatus === "succeeded" && (task.lastRunQueued || task.lastRunInProgress)
            ? "running"
            : task.lastRunStatus,
        ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller?.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const title = firstLineTitle(input.title);
          const caller = (yield* McpInvocationContext.McpInvocationContext).thread?.threadId;
          // The fork's own link names only the chat it was copied from.
          yield* addOwnerCauses(targetThreadId, [caller ?? UNKNOWN_CAUSE]);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(title === undefined ? {} : { title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) =>
      input.modelSelection === undefined && input.account === undefined && input.pool === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          projection: { thread },
        } = yield* readThread(input.threadId);
        return {
          threadId: thread.id,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const {
          scope,
          threads,
          limits,
          projection: { thread },
        } = yield* readThread(input.threadId);
        const modelSelection = input.modelSelection;
        if (modelSelection !== undefined) {
          const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
          yield* refuseAgentModePick({
            callerRuntimeMode: limits.runtimeMode,
            picked: modelSelection.options,
            descriptors: providerOptionDescriptors(
              providers.find((provider) => provider.instanceId === modelSelection.instanceId),
            ),
            held:
              thread.modelSelection.instanceId === modelSelection.instanceId
                ? thread.modelSelection.options
                : undefined,
          });
        }
        const actor = yield* accountChoiceActor(scope);
        const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
          Effect.mapError(unavailable),
        );
        const runsOn = modelSelection?.instanceId ?? thread.providerInstanceId;
        const account = yield* resolveAccountChoice(
          yield* checkAccountRequest({
            work: "change",
            thread,
            person: actor === "user",
            request: {
              account: input.account,
              pool: input.pool,
              ...(runsOn !== thread.providerInstanceId && { instanceId: runsOn }),
            },
            runsOn,
          }),
          modelSelection ?? thread.modelSelection,
          {
            thread,
            person: actor === "user",
            projectPools: resolveProjectSettings(settings, thread.projectId).settings.accountPools,
          },
        );
        let sequence: number | undefined;
        if (account.choice || account.poolId) {
          let choice = account.choice;
          const { current } = yield* AccountTurnPlannerSlot;
          if (actor === "user" && choice && current) {
            const planned = yield* current
              .planThreadCreate({
                modelSelection: modelSelection ?? thread.modelSelection,
                projectId: thread.projectId,
                accountMode: undefined,
                accountChoice: choice,
                accountPool: account.poolId
                  ? { poolId: account.poolId, from: "thread" }
                  : thread.accountPool,
                acceptedCrossings: thread.acceptedCrossings,
                person: true,
                isInstanceDisabled: (instanceId) =>
                  !resolveProjectProviderInstanceEnabled(settings, thread.projectId, instanceId),
              })
              .pipe(
                Effect.mapError((error) =>
                  accountChoiceFailure(
                    new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: error.message,
                    }),
                  ),
                ),
              );
            if (planned.accountChoice?._tag === "picked") choice = planned.accountChoice;
          }
          const result = yield* threads
            .dispatch({
              type: "thread.account-choice.set",
              threadId: thread.id,
              commandId: yield* newCommandId(),
              createdBy: actor,
              poolId: account.poolId,
              choice,
              modelSelection,
            })
            .pipe(Effect.mapError((error) => accountChoiceFailure(dispatchFailure(error))));
          sequence = result.sequence;
        } else if (modelSelection !== undefined) {
          const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
          const result = yield* threads
            .dispatch({
              type,
              threadId: thread.id,
              commandId: yield* newCommandId(),
              modelSelection,
            })
            .pipe(Effect.mapError(dispatchFailure));
          sequence = result.sequence;
        }
        if (sequence === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass a model, account, or pool to configure.",
          });
        return { sequence };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.afterForwarding(
    McpToolAccess.either(
      (input) => input.action !== "respond",
      McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          if (input.action === "list") {
            const { projection } = yield* readThread(input.threadId, ["runtimeRequests"], {
              runtimeRequestStatuses: ["pending"],
            });
            return {
              requestIds: projection.runtimeRequests
                .filter((request) => request.kind === "user_input" && request.status === "pending")
                .map((request) => request.id),
            };
          }
          const requestId = yield* required(input.requestId, "requestId");
          const { item } = yield* readQuestion({ threadId: input.threadId, requestId });
          return { requestId, questions: item.questions };
        }),
      ),
      writesThread((input) =>
        Effect.gen(function* () {
          const requestId = yield* required(input.requestId, "requestId");
          const answers = yield* required(input.answers, "answers");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const answeredBy = McpInvocationContext.callerThread(scope);
          const { threads, projection, item } = yield* readQuestion({
            threadId: input.threadId,
            requestId,
          });
          const questionIds = new Set(item.questions.map((question) => question.id));
          const { sequence, storedEvents } = yield* threads
            .dispatch({
              type: "runtime-request.respond",
              threadId: projection.thread.id,
              commandId: yield* newCommandId(),
              requestId,
              answers: normalizeAnswerKeys(answers, questionIds),
              createdBy: "agent",
              creationSource: "mcp",
              ...(answeredBy === undefined ? {} : { answeredBy }),
            })
            .pipe(Effect.mapError(dispatchFailure));
          if (scope.client?.linked !== true) return { sequence };
          const events = storedEvents.map(({ event }) => event);
          const run = events.find((event) => event.type === "run.created")?.payload;
          const message = events
            .filter((event) => event.type === "message.updated")
            .find(({ payload }) => payload.id === run?.userMessageId)?.payload;
          if (run === undefined || message === undefined) return { sequence };
          return {
            sequence,
            started: { runId: run.id, status: run.status, message: message.text },
          };
        }),
      ),
    ),
    // The answer started its run on the other machine. Only this side can record it as a task.
    ({ threadId, requestId }, environmentId, answered) =>
      Effect.gen(function* () {
        if (
          !("started" in answered) ||
          answered.started === undefined ||
          threadId === undefined ||
          requestId === undefined
        )
          return answered;
        const { runId, status, message } = answered.started;
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const remote = yield* RemoteDelegation.RemoteDelegation;
        const { taskId } = yield* remote.followUp(
          scope,
          environmentId,
          { message, answeredRequestId: requestId },
          {
            threadId,
            messageId: MessageId.make(`async-answer:${requestId}`),
            runId,
            status,
            delivery: status === "queued" ? "queued" : "started",
          },
        );
        return { sequence: answered.sequence, ...(taskId === undefined ? {} : { taskId }) };
      }),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message: rejectionText(error),
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threads, projection: queued } = yield* readThread(input.threadId, ["runs"], {
          runStatuses: input.action === "list" ? ["queued", "running"] : ["queued"],
        });
        const messages = yield* threads
          .getMessagesById(
            queued.thread.id,
            queued.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
          )
          .pipe(Effect.mapError(unavailable));
        const projection = { runs: queued.runs, messages: [...messages.values()] };
        if (input.action === "list") {
          const active = queued.runs.find((run) => run.status === "running");
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            ...(active?.activeAttemptId
              ? { targetRunId: active.id, restartForSkillAttemptId: active.activeAttemptId }
              : {}),
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            const { threads, projection } = yield* readThread(input.threadId);
            // An agent must not turn a person's queued message into a provider sign-out.
            const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
              type: "queued-run.edit",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              runId,
              text,
            }).pipe(
              Effect.mapError((error) =>
                error._tag === "EnvironmentAuthorizationError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "A queued message cannot be edited into a provider sign-out.",
                    })
                  : dispatchFailure(error),
              ),
            );
            const result = yield* threads
              .dispatch({ ...command, keepContextLinks: true })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence };
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const { restartForSkillAttemptId } = input;
            const targetRunId =
              restartForSkillAttemptId === undefined
                ? input.targetRunId
                : yield* required(input.targetRunId, "targetRunId");
            if (targetRunId === undefined) {
              const { threads, projection } = yield* readThread(input.threadId);
              const steered = yield* threads
                .steerQueuedRun({
                  threadId: projection.thread.id,
                  commandId: yield* newCommandId(),
                  queuedRunId: runId,
                })
                .pipe(Effect.mapError(dispatchFailure));
              if (steered) return { delivery: "steered" as const };
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "The thread has no running turn that can take this message now, so it stays queued.",
              });
            }
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
              ...(restartForSkillAttemptId === undefined ? {} : { restartForSkillAttemptId }),
            }));
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_question_take_over: writesThread(dismissWritten),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const byOwnAgent = caller?.id === projection.thread.id;
      if (input.action === "settle" || (input.action === "archive" && byOwnAgent)) {
        return yield* threads
          .closeThread({ ...common, action: input.action, byOwnAgent })
          .pipe(Effect.mapError(dispatchFailure));
      }
      if (input.action === "move_to_workspace") {
        const workspaceId = yield* required(input.workspaceId, "workspaceId");
        const settings = yield* ServerSettings.ServerSettingsService;
        const { sidebarProfiles } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        if (!sidebarProfiles.some((profile) => profile.id === workspaceId)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "No saved workspace has that `workspaceId`. `t3_environment_read` lists them in `sidebarProfiles`.",
          });
        }
        // The app files a coordinator thread by the chosen login, ahead of any tag.
        const { environmentId } = yield* McpInvocationContext.McpInvocationContext;
        const fixed = sidebarProfiles.find(
          (profile) => profile.coordinatorEnvironmentId === environmentId,
        );
        if (
          fixed !== undefined &&
          fixed.id !== workspaceId &&
          (yield* CoordinatorService.isCoordinatorThread(projection.thread.id))
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              'The coordinator thread stays in the workspace that runs it. Change that workspace\'s "Coordinator runs on" setting.',
          });
        }
        return yield* replaceTag(
          threads,
          projection.thread,
          `${SIDEBAR_PROFILE_TAG_PREFIX}${workspaceId}`,
          (tag) => tag.startsWith(SIDEBAR_PROFILE_TAG_PREFIX),
        );
      }
      if (input.action === "dismiss_question") {
        // The shell, not the projection's runs, so the latest run is the one the app sees.
        const shell = yield* threads
          .getThreadShell(projection.thread.id)
          .pipe(Effect.mapError(unavailable));
        if (!shell?.possibleQuestionAt || !shell.latestRunCompletedAt) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "This thread has no possible question to dismiss.",
          });
        }
        return yield* replaceTag(
          threads,
          projection.thread,
          questionDismissedTag(shell.latestRunCompletedAt),
          isQuestionDismissedTag,
        );
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          command = {
            ...common,
            type: "thread.snooze",
            snoozedUntil: input.snoozedUntil ?? INDEFINITE_SNOOZE_UNTIL,
          };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        case "pin": {
          // Always send a key, as the client does: the reducer ignores it for a
          // thread that is already pinned, and a projection read before this
          // command can be stale if an unpin commits in between.
          const orderKey = yield* topOfPinnedRunKey(threads);
          command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  t3_thread_group: writesThread((input) =>
    Effect.gen(function* () {
      yield* threadGroupsOn;
      const { threads, projection } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const current = projection.thread.group ?? null;
      if (input.action === "group" && !input.group) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "group requires `group` with an id and name.",
        });
      }
      // Repeating a call, or renaming the thread's own group, is safe. Moving is the user's call.
      if (input.action === "group" && current !== null && current.id !== input.group?.id) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Thread is already in the group "${current.name}" (${current.id}). Use ungroup first to move it.`,
        });
      }
      const icon =
        input.group?.icon ?? (current?.id === input.group?.id ? current?.icon : undefined);
      const result = yield* threads
        .dispatch(
          input.action === "group" && input.group
            ? {
                ...common,
                type: "thread.group.set",
                group: { ...input.group, ...(icon ? { icon } : {}) },
                expectedGroup: current,
              }
            : { ...common, type: "thread.group.set", group: null },
        )
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
