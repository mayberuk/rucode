import { useReachableChief } from "../chief/useChief";
import { type InboxView, useQuestionInbox } from "./useQuestionInbox";
import { useWaitingChats } from "./useWaitingChats";

/** The server lists Chief's own cards too, as calls under this prefix. */
const CHIEF_CARD = "chief:";

/**
 * What waits for the person. The page, the sidebar and the command palette show this one count.
 * While Chief can be reached, its own cards and questions are asked on its page and left out here.
 */
export function useNeedsYouCount() {
  const chief = useReachableChief();
  const all = useQuestionInbox();
  const view = chief === null ? all.view : withoutChiefCards(all.view, chief.environmentId);
  const inbox = { ...all, view };
  const chats = useWaitingChats(view).filter(
    ({ ask, thread }) =>
      ask.kind !== "question" ||
      thread.environmentId !== chief?.environmentId ||
      thread.id !== chief.threadId,
  );
  const waiting = view.needsYou + chats.filter(({ listedCount }) => listedCount === 0).length;
  return {
    chief,
    inbox,
    chats,
    holdsAny: chats.length > 0 || view.questionTotal > 0 || view.unreadable > 0 || inbox.failed,
    /** Null when nothing waits or the first lists are still loading. */
    count: waiting === 0 || inbox.skeleton ? null : inbox.incomplete ? `${waiting}+` : `${waiting}`,
  };
}

function withoutChiefCards(view: InboxView, chiefEnvironmentId: string): InboxView {
  const questions = view.questions.filter(
    ({ environmentId, id }) => environmentId !== chiefEnvironmentId || !id.startsWith(CHIEF_CARD),
  );
  const cards = view.questions.length - questions.length;
  return {
    ...view,
    questions,
    needsYou: view.needsYou - cards,
    questionTotal: view.questionTotal - cards,
  };
}
