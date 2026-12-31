import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadDetails } from "../../../state/threads";
import {
  type ConfirmSection,
  parseConfirmSection,
  parseSentAnswers,
  questionsEndedElsewhere,
  splitSentAnswerText,
} from "./confirmBlock.logic";

const noQuestions = Atom.make<ConfirmSection["questions"] | null>(null);

const confirmHistory = Atom.family((key: string) => {
  const parsedSections = new WeakMap<OrchestrationV2TurnItem, ConfirmSection | null>();
  return Atom.make((get) => {
    const sentQuestions = new Map<MessageId, ConfirmSection["questions"]>();
    // Undefined while the loaded history holds no questions: older pages may still hold some.
    let pending:
      | { id: MessageId; runId: RunId | null; questions: ConfirmSection["questions"] }
      | null
      | undefined;
    for (const { item } of get(
      environmentThreadDetails.timelineVisibleTurnItemsAtom(parseThreadKey(key)),
    )) {
      if (item.type === "assistant_message" && !item.streaming) {
        let section = parsedSections.get(item);
        if (section === undefined) {
          section = parseConfirmSection(item.text);
          parsedSections.set(item, section);
        }
        if (section !== null) {
          pending = { id: item.messageId, runId: item.runId, questions: section.questions };
        }
      } else if (item.type === "user_message" && pending) {
        const { answerText } = splitSentAnswerText(item.text);
        if (
          /^\d+\. /.test(answerText) &&
          parseSentAnswers(pending.questions, answerText) !== null
        ) {
          sentQuestions.set(item.messageId, pending.questions);
          pending = null;
        }
      }
    }
    return { sentQuestions, answerable: pending };
  }).pipe(Atom.setIdleTTL(0));
});

const unloadedConfirmMessageId = Atom.make<MessageId | null | undefined>(undefined);

const noConfirmMessageId = Atom.make<MessageId | null>(null);

/** The message whose questions the server closed without an answer in this chat. */
export const endedConfirmMessageIdAtom = Atom.family((key: string | null) =>
  key === null
    ? noConfirmMessageId
    : Atom.make((get) => {
        const { answerable } = get(confirmHistory(key));
        if (!answerable) return null;
        const thread = get(environmentThreadDetails.quietThreadAtom(parseThreadKey(key)))
          ?.projection.thread;
        return questionsEndedElsewhere(
          answerable.questions,
          answerable.runId,
          thread?.closedQuestions,
        )
          ? answerable.id
          : null;
      }).pipe(Atom.setIdleTTL(0)),
);

export const answerableConfirmMessageIdAtom = Atom.family((key: string | null) =>
  key === null
    ? unloadedConfirmMessageId
    : Atom.make((get) => {
        if (get(environmentThreadDetails.statusAtom(parseThreadKey(key))) !== "live")
          return undefined;
        const { answerable } = get(confirmHistory(key));
        if (!answerable) return answerable;
        return answerable.id === get(endedConfirmMessageIdAtom(key)) ? null : answerable.id;
      }).pipe(Atom.setIdleTTL(0)),
);

const sentQuestions = Atom.family((key: string) =>
  Atom.family((id: MessageId) =>
    Atom.make((get) => get(confirmHistory(key)).sentQuestions.get(id) ?? null).pipe(
      Atom.setIdleTTL(0),
    ),
  ),
);

export function useSentAnswers(
  threadRef: ScopedThreadRef | null,
  messageId: MessageId,
  text: string,
  citations: ReturnType<typeof collectAssistantCitations>,
) {
  const { answerText, leadingCitations, leadingCitationCount } = splitSentAnswerText(
    text,
    citations,
  );
  const questions = useAtomValue(
    threadRef !== null && /^\d+\. /.test(answerText)
      ? sentQuestions(threadKey(threadRef))(messageId)
      : noQuestions,
  );
  if (questions === null) return null;
  const answers = parseSentAnswers(questions, answerText);
  if (answers === null) return null;
  return {
    ...answers,
    questions,
    leadingCitations,
    leadingCitationCount,
  };
}
