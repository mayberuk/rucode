import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { MessageId, ScopedThreadRef } from "@t3tools/contracts";
import type { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { Atom } from "effect/reactivity";

import { environmentThreadDetails } from "../../../state/threads";
import { parseConfirmSection, parseSentAnswers, splitSentAnswerText } from "./confirmBlock.logic";

const noPrecedingReply = Atom.make<string | null>(null);

const precedingReplies = Atom.family((key: string) =>
  Atom.make((get) => {
    const replies = new Map<MessageId, string>();
    let preceding: string | null = null;
    for (const { item } of get(
      environmentThreadDetails.timelineVisibleTurnItemsAtom(parseThreadKey(key)),
    )) {
      if (item.type === "assistant_message") {
        preceding = item.streaming ? null : item.text;
      } else if (item.type === "user_message") {
        if (preceding !== null) replies.set(item.messageId, preceding);
        preceding = null;
      }
    }
    return replies;
  }).pipe(Atom.setIdleTTL(0)),
);

const precedingReply = Atom.family((key: string) =>
  Atom.family((id: MessageId) =>
    Atom.make((get) => get(precedingReplies(key)).get(id) ?? null).pipe(Atom.setIdleTTL(0)),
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
  const reply = useAtomValue(
    threadRef !== null && /^\d+\. /.test(answerText)
      ? precedingReply(threadKey(threadRef))(messageId)
      : noPrecedingReply,
  );
  if (reply === null) return null;
  const section = parseConfirmSection(reply);
  if (section === null) return null;
  const answers = parseSentAnswers(section.questions, answerText);
  if (answers === null) return null;
  return {
    ...answers,
    questions: section.questions,
    leadingCitations,
    leadingCitationCount,
  };
}
