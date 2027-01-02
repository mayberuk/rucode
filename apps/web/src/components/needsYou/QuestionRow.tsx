import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  splitQuestion,
  undoSecondsLeft,
  URGENT_MS,
} from "@t3tools/client-runtime/state/question-inbox-view";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useSyncExternalStore } from "react";

import { Button, InlineButton } from "~/components/ui/button";
import { useNowMinute } from "~/hooks/useNowMinute";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";

import { AccountAskLine, useQuestionText } from "../accountAsk/AccountAskCard";
import { InboxItem, Receipt, RowMeta } from "./InboxItem";
import { QuestionDetail } from "./QuestionDetail";
import { type AnswerListener, useQuestionAnswer } from "./useQuestionAnswer";
import type { InboxQuestion } from "./useQuestionInbox";

const everySecond = (onChange: () => void) => {
  const timer = setInterval(onChange, 1_000);
  return () => clearInterval(timer);
};

function UndoButton(props: {
  environmentId: EnvironmentId;
  until: string;
  disabled: boolean;
  onUndo: () => void;
}) {
  const gt = useGT();
  const seconds = useSyncExternalStore(everySecond, () =>
    undoSecondsLeft(props.until, toServerClock(props.environmentId, Date.now())),
  );
  if (seconds === 0) return null;
  return (
    <Button size="sm-touch" variant="outline" disabled={props.disabled} onClick={props.onUndo}>
      {gt`Undo (${{ seconds }} s)`}
    </Button>
  );
}

/** The answer that was given, while it is recorded and can still be undone. */
function Answered(props: {
  headline: string;
  question: InboxQuestion;
  answer: ReturnType<typeof useQuestionAnswer>;
}) {
  const { answer, question } = props;
  const { pending } = question;
  const gt = useGT();
  return (
    <Receipt
      title={props.headline}
      note={<AccountAskLine accountAsk={question.accountAsk} />}
      saving={pending === null}
      problem={answer.problem}
      action={
        pending && !answer.readOnly ? (
          <UndoButton
            environmentId={question.environmentId}
            until={pending.until}
            disabled={answer.undoing || answer.offline}
            onUndo={answer.undo}
          />
        ) : null
      }
    >
      {pending
        ? gt`You answered “${{ answer: pending.label }}”`
        : answer.closing
          ? gt`Closing. Nothing is picked.`
          : gt`Saving your answer`}
    </Receipt>
  );
}

/** A question that has left the list since the person answered or closed it here. */
export function AnsweredEarlier(props: { question: InboxQuestion; optionKey: string | null }) {
  const { question, optionKey } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const questionText = useQuestionText();
  const thread = question.threadCount === 1 ? question.threads[0] : undefined;
  const option = question.options.find(({ key }) => key === optionKey);
  const label =
    question.accountAsk && option
      ? option.key === "allow"
        ? gt`Allow`
        : gt`No`
      : (option?.shortLabel ?? option?.label);
  return (
    <Receipt
      title={splitQuestion(questionText(question)).headline}
      note={<AccountAskLine accountAsk={question.accountAsk} />}
      dropped={optionKey === null}
      action={
        thread ? (
          <InlineButton
            tone="muted"
            touchTarget="padded"
            className="shrink-0"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(
                  scopeThreadRef(question.environmentId, thread.threadId),
                ),
              })
            }
          >
            {gt`Open chat`}
          </InlineButton>
        ) : null
      }
    >
      {label === undefined
        ? gt`Closed. Nothing is picked.`
        : gt`You answered “${{ answer: label }}”`}
    </Receipt>
  );
}

export function QuestionRow(props: {
  question: InboxQuestion;
  environmentName: string | null;
  /** For a step that is not due, which stands apart from its project. */
  laterIn?: string | null;
  open: boolean;
  /** Whether the number keys answer it. */
  digits: boolean;
  openedByItself: boolean;
  onOpenChange: (open: boolean) => void;
  onAnswer: AnswerListener;
}) {
  const { question } = props;
  const gt = useGT();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const answer = useQuestionAnswer(question, props.onAnswer);
  const questionText = useQuestionText();
  const { headline, rest } = splitQuestion(questionText(question));
  if (question.pending !== null || answer.recording) {
    return <Answered headline={headline} question={question} answer={answer} />;
  }

  const minutes =
    question.fallback === undefined
      ? 0
      : Math.floor((Date.parse(question.fallback.at) - now) / 60_000);
  return (
    <InboxItem
      title={headline}
      note={props.open ? null : <AccountAskLine accountAsk={question.accountAsk} />}
      open={props.open}
      onOpenChange={props.onOpenChange}
      meta={
        answer.problem !== null && !props.open ? (
          <RowMeta urgent>{answer.closing ? gt`Not closed` : gt`Not saved`}</RowMeta>
        ) : minutes > 0 ? (
          <RowMeta urgent={minutes * 60_000 < URGENT_MS}>
            {minutes >= 60
              ? gt`${{ hours: Math.floor(minutes / 60) }} h left`
              : gt`${{ minutes }} min left`}
          </RowMeta>
        ) : props.laterIn !== undefined ? (
          <RowMeta>
            <span className="truncate" dir={textDirection(props.laterIn ?? "")}>
              {props.laterIn}
            </span>
          </RowMeta>
        ) : null
      }
    >
      <QuestionDetail
        question={question}
        answer={answer}
        rest={rest}
        environmentName={props.environmentName}
        digits={props.digits}
        openedByItself={props.openedByItself}
        later={props.laterIn !== undefined}
      />
    </InboxItem>
  );
}
