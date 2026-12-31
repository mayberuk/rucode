import { CommandId, type RuntimeRequestId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import {
  PendingInboxAlreadyAnsweredError,
  PendingInboxNotAnswerableError,
  PendingInboxNotFoundError,
  type PendingInboxAnswer,
  type PendingInboxAnswered,
  type PendingInboxItem,
  type PendingInboxList,
  type PendingInboxPrompt,
} from "@t3tools/contracts/pendingRequestInbox";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";

type PromptCard = ProjectionStore.PendingRuntimeRequestCard["item"];

function toPrompt(item: PromptCard): PendingInboxPrompt {
  if (item.type === "approval_request") {
    return {
      type: "approval",
      requestKind: item.requestKind,
      prompt: item.prompt ?? item.title ?? "",
      reason: item.reason ?? null,
    };
  }
  return {
    type: "questions",
    questions: item.questions.map((question) => ({
      id: question.id,
      header: question.header,
      question: question.question,
      multiSelect: question.multiSelect === true,
      options: question.options.map((option) => ({
        label: option.label,
        value: option.value ?? option.label,
        description: option.description,
      })),
    })),
  };
}

function refusal(
  request: OrchestrationV2RuntimeRequest,
  prompt: PendingInboxPrompt,
): "not_resumable" | "typed_answer_needed" | undefined {
  if (request.responseCapability.type === "not_resumable") return "not_resumable";
  if (prompt.type === "approval") {
    return prompt.requestKind === "mcp-elicitation" ? "typed_answer_needed" : undefined;
  }
  return prompt.questions.length === 0 ||
    prompt.questions.some((question) => question.options.length === 0)
    ? "typed_answer_needed"
    : undefined;
}

// Only option values the prompt offers, one entry per question, so no answer carries free text.
function validAnswer(
  prompt: PendingInboxPrompt,
  body: PendingInboxAnswer,
):
  | Pick<
      Extract<OrchestrationV2Command, { type: "runtime-request.respond" }>,
      "answers" | "decision"
    >
  | undefined {
  if (prompt.type === "approval") {
    return body.type === "decision" ? { decision: body.decision } : undefined;
  }
  if (body.type !== "answers") return undefined;
  const given = Object.keys(body.answers);
  if (
    given.length !== prompt.questions.length ||
    !prompt.questions.every((question) => Object.hasOwn(body.answers, question.id))
  ) {
    return undefined;
  }
  for (const question of prompt.questions) {
    const offered = new Set(question.options.map((option) => option.value));
    const answer = body.answers[question.id];
    if (question.multiSelect) {
      if (
        !Array.isArray(answer) ||
        answer.length === 0 ||
        new Set(answer).size !== answer.length ||
        !answer.every((value) => offered.has(value))
      ) {
        return undefined;
      }
    } else if (typeof answer !== "string" || !offered.has(answer)) {
      return undefined;
    }
  }
  return { answers: body.answers };
}

const alreadyAnswered = (status: Exclude<OrchestrationV2RuntimeRequest["status"], "pending">) =>
  new PendingInboxAlreadyAnsweredError({ code: "already_answered", status });

const notAnswerable = (reason: PendingInboxNotAnswerableError["reason"]) =>
  new PendingInboxNotAnswerableError({ code: "not_answerable", reason });

export class PendingRequestInbox extends Context.Service<
  PendingRequestInbox,
  {
    readonly list: () => Effect.Effect<PendingInboxList, ProjectionStore.ProjectionStoreV2Error>;
    readonly answer: (input: {
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly body: PendingInboxAnswer;
    }) => Effect.Effect<
      PendingInboxAnswered,
      | PendingInboxAlreadyAnsweredError
      | PendingInboxNotFoundError
      | PendingInboxNotAnswerableError
      | ProjectionStore.ProjectionStoreV2Error
      | Effect.Error<ReturnType<typeof ThreadMessageIntake.dispatchCommand>>
      | ServerRuntimeStartup.ServerRuntimeStartupError
    >;
  }
>()("t3/pendingRequests/PendingRequestInbox") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
  const random = yield* SecureRandom.SecureRandom;
  const intakeContext = yield* Effect.context<
    | ThreadManagement.ThreadManagementService
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | DocumentText.DocumentText
  >();
  // The panel polls every few seconds; one warning per request keeps the log readable.
  const reportedWithoutCard = new Set<RuntimeRequestId>();

  const list = Effect.fn("PendingRequestInbox.list")(function* () {
    const { cards, withoutCard } = yield* ProjectionStore.listPendingRuntimeRequestCards().pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    for (const { threadId, requestId } of withoutCard) {
      if (reportedWithoutCard.has(requestId)) continue;
      reportedWithoutCard.add(requestId);
      yield* Effect.logWarning("pending runtime request has no prompt card", {
        threadId,
        requestId,
      });
    }
    const items = cards.map((card): PendingInboxItem => {
      const prompt = toPrompt(card.item);
      return {
        threadId: card.item.threadId,
        requestId: card.request.id,
        projectName: card.projectName,
        threadTitle: card.threadTitle,
        createdAt: card.request.createdAt,
        answerable: refusal(card.request, prompt) === undefined,
        prompt,
      };
    });
    return { items };
  });

  const readRequest = (threadId: ThreadId, requestId: RuntimeRequestId) =>
    projections.getRuntimeResponseContext(threadId, requestId).pipe(
      Effect.catchTags({
        ProjectionStoreThreadNotFoundError: () =>
          Effect.succeed({ request: undefined, item: undefined }),
      }),
    );

  const answer = Effect.fn("PendingRequestInbox.answer")(function* (input: {
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly body: PendingInboxAnswer;
  }) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
      "orchestration_v2.runtime_request_id": input.requestId,
    });
    const { request, item } = yield* readRequest(input.threadId, input.requestId);
    if (request === undefined) {
      return yield* new PendingInboxNotFoundError({ code: "not_found" });
    }
    if (request.status !== "pending") return yield* alreadyAnswered(request.status);
    if (item?.type !== "user_input_request" && item?.type !== "approval_request") {
      return yield* notAnswerable("typed_answer_needed");
    }
    const prompt = toPrompt(item);
    const refused = refusal(request, prompt);
    if (refused !== undefined) return yield* notAnswerable(refused);
    const response = validAnswer(prompt, input.body);
    if (response === undefined) return yield* notAnswerable("invalid_answer");

    const commandId = CommandId.make(`pending-inbox:${yield* random.uuidV4()}`);
    yield* startup
      .enqueueCommand(
        ThreadMessageIntake.dispatchCommand(
          {
            type: "runtime-request.respond",
            commandId,
            threadId: input.threadId,
            requestId: input.requestId,
            ...response,
          },
          { managesProviders: false },
        ).pipe(Effect.provideContext(intakeContext)),
      )
      .pipe(
        Effect.catch((dispatchError) =>
          Effect.gen(function* () {
            // A request only leaves pending for a terminal status, so this read cannot race back.
            const { request: current } = yield* readRequest(input.threadId, input.requestId);
            if (current !== undefined && current.status !== "pending") {
              return yield* alreadyAnswered(current.status);
            }
            return yield* dispatchError;
          }),
        ),
      );
    return { outcome: "answered" as const };
  });

  return PendingRequestInbox.of({ list, answer });
});

export const layer = Layer.effect(PendingRequestInbox, make);
