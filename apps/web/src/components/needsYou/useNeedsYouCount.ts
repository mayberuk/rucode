import { useQuestionInbox } from "./useQuestionInbox";
import { useWaitingChats } from "./useWaitingChats";

/** What waits for the person. The page, the sidebar and the command palette show this one count. */
export function useNeedsYouCount() {
  const inbox = useQuestionInbox();
  const chats = useWaitingChats(inbox.view);
  const waiting = inbox.view.needsYou + chats.filter(({ listedCount }) => listedCount === 0).length;
  return {
    inbox,
    chats,
    /** Null when nothing waits or the first lists are still loading. */
    count: waiting === 0 || inbox.skeleton ? null : inbox.incomplete ? `${waiting}+` : `${waiting}`,
  };
}
