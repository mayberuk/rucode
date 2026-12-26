import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { undoSecondsLeft } from "@t3tools/client-runtime/state/question-inbox-view";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  QuestionInboxError,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { part, plural, useGT, useLocale } from "gt-react";
import { Fragment, type ReactNode, useState, useSyncExternalStore } from "react";

import { openNoteSource } from "~/components/notes/openNoteSource";
import { Button, InlineButton } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { questionInboxEnvironment } from "~/state/questionInbox";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { useEnvironmentScopeDenied } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

import type { InboxQuestion } from "./useQuestionInbox";

type Progress = Pick<InboxQuestion, "pending" | "progress">;

type Request =
  | { readonly kind: "idle" }
  | { readonly kind: "sending"; readonly undoing: boolean }
  | { readonly kind: "sent"; readonly undoing: boolean; readonly before: Progress }
  | {
      readonly kind: "refused";
      readonly undoing: boolean;
      readonly before: Progress;
      readonly error: unknown;
    };

const IDLE: Request = { kind: "idle" };
const isInboxError = Schema.is(QuestionInboxError);

const everySecond = (onChange: () => void) => {
  const timer = setInterval(onChange, 1_000);
  return () => clearInterval(timer);
};

function UndoButton(props: {
  environmentId: EnvironmentId;
  until: string;
  disabled: boolean;
  inCard: boolean;
  onUndo: () => void;
}) {
  const gt = useGT();
  const seconds = useSyncExternalStore(everySecond, () =>
    undoSecondsLeft(props.until, toServerClock(props.environmentId, Date.now())),
  );
  if (seconds === 0) return null;
  return (
    <Button
      size={props.inCard ? "sm-touch" : "sm"}
      variant="outline"
      disabled={props.disabled}
      onClick={props.onUndo}
    >
      {gt`Undo (${{ seconds }} s)`}
    </Button>
  );
}

function Facts({ children }: { children: ReadonlyArray<ReactNode> }) {
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground text-xs">
      {children.filter(Boolean).map((fact, index) => (
        // The list is rebuilt whole from fixed positions.
        // oxlint-disable-next-line react/no-array-index-key
        <Fragment key={index}>
          {index > 0 ? <span aria-hidden>·</span> : null}
          {fact}
        </Fragment>
      ))}
    </div>
  );
}

export function QuestionRow(props: {
  question: InboxQuestion;
  environmentName: string | null;
  inCard?: boolean;
}) {
  const { question, inCard = false } = props;
  const { environmentId, id, pending, progress, earlier } = question;
  const gt = useGT();
  const locale = useLocale();
  const navigate = useNavigate();
  const now = Date.parse(`${useNowMinute()}Z`);
  // The list can arrive before the host says what this client may do. The buttons stay until it
  // refuses, and a press made before then waits for its word.
  const readOnly = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const answer = useAtomCommand(questionInboxEnvironment.answer, { reportFailure: false });
  const notNeeded = useAtomCommand(questionInboxEnvironment.notNeeded, { reportFailure: false });
  const undo = useAtomCommand(questionInboxEnvironment.undo, { reportFailure: false });
  const [request, setRequest] = useState<Request>(IDLE);

  // The list has moved past the request, so neither it nor its refusal holds any more.
  if (
    (request.kind === "sent" || request.kind === "refused") &&
    (request.undoing ? pending?.until !== request.before.pending?.until : pending !== null)
  ) {
    setRequest(IDLE);
  }

  const busy =
    pending === null &&
    (progress?.status === "recording" ||
      (request.kind === "sending" && !request.undoing) ||
      // Any environment's change rebuilds the question itself, so only its progress tells.
      (request.kind === "sent" && (progress === null || progress === request.before.progress)));

  const send = async (run: () => Promise<AtomCommandResult<unknown, unknown>>, undoing = false) => {
    setRequest({ kind: "sending", undoing });
    const result = await run();
    const before = { pending, progress };
    setRequest(
      result._tag === "Success"
        ? { kind: "sent", undoing, before }
        : { kind: "refused", undoing, before, error: squashAtomCommandFailure(result) },
    );
  };

  const openThread = (threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });

  const refusal = () => {
    if (busy) return null;
    if (request.kind !== "refused") {
      if (pending !== null || progress?.status !== "failed") return null;
      return progress.detail ?? gt`The answer wasn't recorded. Try again.`;
    }
    const error = isInboxError(request.error) ? request.error : null;
    if (error?.reason === "nowhere-to-answer") {
      const thread = question.threads[0];
      return thread ? (
        <InlineButton touchTarget="padded" onClick={() => openThread(thread.threadId)}>
          {gt`Open the thread to answer`}
        </InlineButton>
      ) : (
        gt`Open the thread to answer`
      );
    }
    if (error?.detail) return error.detail;
    if (error?.reason === "closed") return gt`This question is already closed`;
    if (error?.reason === "too-late") return gt`Too late to undo`;
    if (error?.reason === "dp-missing") return gt`dispatch is not installed`;
    return request.undoing
      ? gt`Couldn't undo. Try again.`
      : gt`The answer wasn't recorded. Try again.`;
  };
  const problem = refusal();

  const timeLeft = () => {
    if (question.endsAt === null) return null;
    const minutes = Math.floor((Date.parse(question.endsAt) - now) / 60_000);
    if (minutes <= 0) return null;
    return minutes >= 60
      ? gt`ends in ${{ hours: Math.floor(minutes / 60) }} h`
      : gt`ends in ${{ minutes }} min`;
  };
  const ends = timeLeft();

  const count = question.threadCount;
  const threads = gt`${plural(
    { count },
    {
      one: part`asked in ${{ count }} thread`,
      other: part`asked in ${{ count }} threads`,
    },
  )}`;

  return (
    <li data-question={id} className={cn("space-y-2", inCard ? "min-w-0 pt-2" : "py-4")}>
      <p className="whitespace-pre-wrap text-sm wrap-anywhere">{question.question}</p>
      <Facts>
        {[
          question.initiative ? <span className="wrap-anywhere">{question.initiative}</span> : null,
          !inCard && count > 0 && question.threads.length === 0 ? (
            <span>{threads}</span>
          ) : !inCard && count > 0 ? (
            <Menu>
              <MenuTrigger render={<InlineButton tone="muted" touchTarget="padded" />}>
                {threads}
              </MenuTrigger>
              <MenuPopup align="start">
                {question.threads.map((thread) => (
                  <MenuItem key={thread.threadId} onClick={() => openThread(thread.threadId)}>
                    {thread.title}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          ) : null,
          ends ? <span>{ends}</span> : null,
          question.estimateUsd === null ? null : <span>${question.estimateUsd}</span>,
          props.environmentName ? <span>{props.environmentName}</span> : null,
        ]}
      </Facts>
      {!inCard && earlier ? (
        <p className="text-muted-foreground text-xs wrap-anywhere">
          <span>
            {gt`You said on ${{
              date: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(
                new Date(earlier.at),
              ),
            }}:`}
          </span>{" "}
          “
          <InlineButton
            tone="muted"
            className="max-w-full wrap-anywhere [--inline-button-text-align:start] [--inline-button-white-space:normal]"
            onClick={() =>
              void openNoteSource(
                environmentId,
                {
                  threadId: earlier.threadId,
                  messageId: earlier.messageId,
                  threadTitle: "",
                  at: earlier.at,
                  by: "user",
                },
                earlier.quote,
                navigate,
              )
            }
          >
            {earlier.quote}
          </InlineButton>
          ”
        </p>
      ) : null}
      {pending ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <p className="min-w-0 text-sm wrap-anywhere">
            {gt`Answered “${{ answer: pending.label }}”`}
          </p>
          {!readOnly ? (
            <UndoButton
              environmentId={environmentId}
              until={pending.until}
              inCard={inCard}
              disabled={request.kind === "sending" || request.kind === "sent"}
              onUndo={() => void send(() => undo({ environmentId, input: { id } }), true)}
            />
          ) : null}
        </div>
      ) : !readOnly ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {question.options.map((option) => (
            <Button
              key={option.key}
              size="multiline"
              variant={inCard ? "default" : "outline"}
              className={cn("max-w-full wrap-anywhere", inCard && "max-sm:min-h-11")}
              disabled={busy || request.kind === "sending"}
              onClick={() =>
                void send(() => answer({ environmentId, input: { id, optionKey: option.key } }))
              }
            >
              {option.label}
            </Button>
          ))}
          <InlineButton
            tone="muted"
            touchTarget="padded"
            className={cn("ml-auto", inCard && "max-sm:min-h-11")}
            disabled={busy || request.kind === "sending"}
            onClick={() => void send(() => notNeeded({ environmentId, input: { id } }))}
          >
            {gt`Not needed`}
          </InlineButton>
        </div>
      ) : null}
      {busy ? (
        <p role="status" className="text-muted-foreground text-xs">
          {gt`Recording`}
        </p>
      ) : null}
      {problem ? (
        <p
          role="alert"
          className="text-destructive-foreground text-xs whitespace-pre-wrap wrap-anywhere"
        >
          {problem}
        </p>
      ) : null}
    </li>
  );
}
