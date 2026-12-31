import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { QUESTION_ANSWER_MESSAGE_ID_PREFIX } from "../orchestration-v2/SettlementHolds.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { DpQuestion } from "./dpQuestions.ts";

const QUESTION_LINE_MAX = 200;

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export const questionLine = (id: string) => `Question ${id}`;

export const optionLine = (label: string) => `Answer: ${oneLine(label)}`;

export const answerText = (question: DpQuestion, line: string) => {
  const asked = Array.from(oneLine(question.question)).slice(0, QUESTION_LINE_MAX).join("");
  // Claude would run a leading "/" as a command, and dp refuses to quote a message that opens with "<".
  const opening = /^[</]/.test(asked) ? `Re: ${asked}` : asked;
  return `${opening}\n${line}\n${questionLine(question.id)}`;
};

export const askingThreads = (question: DpQuestion) => [
  ...new Set(
    [question.askedBy?.thread, ...question.places].flatMap((thread) =>
      Option.toArray(decodeThreadId(thread)),
    ),
  ),
];

/** Sends what the person answered into threads. It records nothing with dp. */
export const makeAnswerMessages = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  let attempts = 0;

  const shellOf = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.tapError(() =>
        Effect.logWarning("could not read a thread to answer a question in", { threadId }),
      ),
      Effect.orElseSucceed(() => null),
      Effect.map((shell) =>
        shell !== null && shell.deletedAt === null && shell.archivedAt === null ? shell : null,
      ),
    );

  const send = Effect.fnUntraced(function* (
    id: string,
    to: Pick<ThreadManagementService.ThreadManagementSendInput, "threadId" | "projectId">,
    text: string,
    from: Pick<
      ThreadManagementService.ThreadManagementSendInput,
      "createdBy" | "creationSource"
    > = { createdBy: "user", creationSource: "web" },
  ) {
    const attempt = `${id}:${yield* Clock.currentTimeMillis}-${++attempts}`;
    const messageId = MessageId.make(`${QUESTION_ANSWER_MESSAGE_ID_PREFIX}${attempt}`);
    yield* threads.sendToThread({
      projectId: to.projectId,
      threadId: to.threadId,
      commandId: CommandId.make(`server:question-answer:${attempt}`),
      messageId,
      text,
      attachments: [],
      mode: "auto",
      ...from,
    });
    return messageId;
  });

  /** Tells the thread that asked, unless the answer already stands in its chat. */
  const passOn = Effect.fnUntraced(function* (
    question: DpQuestion,
    text: string,
    answeredIn: ThreadId | null,
  ) {
    for (const threadId of askingThreads(question)) {
      const shell = yield* shellOf(threadId);
      if (shell === null) continue;
      if (threadId === answeredIn) return;
      yield* send(question.id, { threadId, projectId: shell.projectId }, text).pipe(
        Effect.catch((error) =>
          Effect.logWarning("could not pass a recorded answer to the thread that asked", {
            questionId: question.id,
            threadId,
            error: error._tag,
          }),
        ),
      );
      return;
    }
  });

  return { shellOf, send, passOn };
});
