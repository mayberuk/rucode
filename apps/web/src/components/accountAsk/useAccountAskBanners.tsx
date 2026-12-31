import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { KeyRoundIcon } from "lucide-react";

import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { useQuestionAnswer } from "../needsYou/useQuestionAnswer";
import { type InboxQuestion, useQuestionInbox } from "../needsYou/useQuestionInbox";
import {
  AccountAskAnswers,
  AccountAskDetails,
  type AccountAskFacts,
  useAccountAskTitle,
} from "./AccountAskCard";

function ChatAccountAsk({ question, ask }: { question: InboxQuestion; ask: AccountAskFacts }) {
  const answer = useQuestionAnswer(question);
  return (
    <div className="space-y-2 pe-1 pb-1 ps-8 sm:ps-7">
      <AccountAskDetails {...ask} />
      {answer.readOnly ? null : (
        <AccountAskAnswers
          disabled={answer.busy || answer.offline}
          onAnswer={(allow, reason) => answer.answer(allow ? "allow" : "no", reason)}
        />
      )}
      {answer.problem ? (
        <p role="alert" className="text-destructive-foreground wrap-anywhere">
          {answer.problem}
        </p>
      ) : null}
    </div>
  );
}

/** The account questions this chat's agent asked, as cards above its composer. */
export function useAccountAskBanners(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ComposerBannerStackItem[] {
  const { view } = useQuestionInbox();
  const title = useAccountAskTitle();
  return view.questions.flatMap((question) =>
    question.accountAsk &&
    question.environmentId === environmentId &&
    question.threads.some((thread) => thread.threadId === threadId)
      ? [
          {
            id: `account-ask:${question.id}`,
            variant: "info" as const,
            icon: <KeyRoundIcon />,
            title: title(question.accountAsk.accountName),
            wrap: true,
            children: <ChatAccountAsk question={question} ask={question.accountAsk} />,
          },
        ]
      : [],
  );
}
