import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  splitQuestion,
  undoSecondsLeft,
  URGENT_MS,
} from "@t3tools/client-runtime/state/question-inbox-view";
import { type EnvironmentId, questionReachedAt } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatElapsedDurationLabel } from "~/timestampFormat";

import { InboxItem, ROW_CLASS, RowMeta } from "./InboxItem";
import { QuestionDetail } from "./QuestionDetail";
import { useQuestionAnswer } from "./useQuestionAnswer";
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
    <div className={cn(ROW_CLASS, "items-center")}>
      <span className="flex size-4 shrink-0 text-success">
        {pending ? <CheckIcon aria-hidden className="size-4" /> : <Spinner className="size-4" />}
      </span>
      <span className="min-w-0 flex-1">
        <span
          dir={textDirection(props.headline)}
          className="line-clamp-1 text-muted-foreground wrap-anywhere"
        >
          {props.headline}
        </span>
        <span role="status" className="block wrap-anywhere">
          {pending ? gt`You answered “${{ answer: pending.label }}”` : gt`Saving your answer`}
        </span>
        {answer.problem ? (
          <span role="alert" className="block text-destructive-foreground wrap-anywhere">
            {answer.problem}
          </span>
        ) : null}
      </span>
      {pending && !answer.readOnly ? (
        <UndoButton
          environmentId={question.environmentId}
          until={pending.until}
          disabled={answer.undoing}
          onUndo={answer.undo}
        />
      ) : null}
    </div>
  );
}

export function QuestionRow(props: {
  question: InboxQuestion;
  environmentName: string | null;
  /** For a step that is not due, which stands apart from its project and whose age says nothing. */
  laterIn?: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAnswered: () => void;
}) {
  const { question } = props;
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const answer = useQuestionAnswer(question, props.onAnswered);
  const { headline, rest } = splitQuestion(question.question);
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
      open={props.open}
      onOpenChange={props.onOpenChange}
      meta={
        minutes > 0 ? (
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
        ) : (
          <RowMeta>{formatElapsedDurationLabel(questionReachedAt(question), now, m)}</RowMeta>
        )
      }
    >
      <QuestionDetail
        question={question}
        answer={answer}
        rest={rest}
        environmentName={props.environmentName}
        digits={props.open}
        later={props.laterIn !== undefined}
      />
    </InboxItem>
  );
}

/** A question inside another card, such as a run's, where it is always open and fills the width. */
export function QuestionInCard({ question }: { question: InboxQuestion }) {
  const answer = useQuestionAnswer(question);
  const { headline, rest } = splitQuestion(question.question);
  if (question.pending !== null || answer.recording) {
    return (
      <div className="px-3">
        <Answered headline={headline} question={question} answer={answer} />
      </div>
    );
  }
  return (
    <div className="space-y-1">
      <p dir={textDirection(headline)} className="px-3 font-medium text-sm wrap-anywhere">
        {headline}
      </p>
      <QuestionDetail question={question} answer={answer} rest={rest} showSource={false} />
    </div>
  );
}
