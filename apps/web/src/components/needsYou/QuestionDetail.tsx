import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT, useLocale, useMessages } from "gt-react";
import { CheckIcon, ExternalLinkIcon, MessageSquareIcon, SquareKanbanIcon } from "lucide-react";
import { type MouseEvent, type RefObject, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { AccountAskAnswers, AccountAskDetails } from "~/components/accountAsk/AccountAskCard";
import { useOpenLink } from "~/browser/useOpenLink";
import { CommandBlock } from "~/components/CommandBlock";
import { openNoteSource } from "~/components/notes/openNoteSource";
import { Button, InlineButton } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { Kbd } from "~/components/ui/kbd";
import { toastManager } from "~/components/ui/toast";
import { usePrimarySettings } from "~/hooks/useSettings";
import { useNowMinute } from "~/hooks/useNowMinute";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatUpcomingTimestamp } from "~/timestampFormat";

import type { QuestionAnswer } from "./useQuestionAnswer";
import type { InboxQuestion } from "./useQuestionInbox";

/** A second tap meant for the last question lands on the one that opened in its place. */
const STRAY_TAP_MS = 1_000;
const SAYS_WHAT_SILENCE_DOES = /\bif you (?:do nothing|don['’]t answer)\b/i;

const TYPES_OR_CHOOSES =
  "input, textarea, select, [contenteditable='true'], [role=menu], [role=dialog], [role=listbox]";

/** Number keys work while the focus is in the item, so a stray key elsewhere never answers. */
function useDigits(
  list: RefObject<HTMLElement | null>,
  count: number,
  press: (index: number) => void,
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a keydown listener on the item while its question can be answered by number
  useEffect(() => {
    const item = list.current?.closest<HTMLElement>("[data-inbox-item]");
    if (count === 0 || !item) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.target instanceof Element && event.target.closest(TYPES_OR_CHOOSES)) return;
      const index = Number(event.key) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= count) return;
      event.preventDefault();
      press(index);
    };
    item.addEventListener("keydown", onKeyDown);
    return () => item.removeEventListener("keydown", onKeyDown);
  }, [list, count, press]);
}

function Answers(props: {
  question: InboxQuestion;
  answer: QuestionAnswer;
  digits: boolean;
  isStray: (event: MouseEvent) => boolean;
}) {
  const { question, answer } = props;
  const { options } = question;
  const gt = useGT();
  const [pressed, setPressed] = useState<string | null>(null);
  const press = (index: number) => {
    const option = options[index];
    if (option === undefined || answer.busy || answer.offline) return;
    setPressed(option.key);
    if (option.command === undefined) answer.answer(option.key);
  };
  const list = useRef<HTMLUListElement>(null);
  useDigits(list, props.digits ? options.length : 0, press);
  const chosen = options.find(({ key, command }) => key === pressed && command !== undefined);

  return (
    <>
      {options.some((option) => option.command !== undefined) ? (
        <p className="px-3 text-muted-foreground text-sm">
          {gt`For safety, this answer is given in a terminal. Choose one to get its command.`}
        </p>
      ) : null}
      <ul ref={list} className="space-y-2 px-3">
        {options.map((option, index) => (
          <li key={option.key}>
            <Button
              variant="secondary"
              size="multiline"
              className="w-full"
              disabled={answer.busy || answer.offline}
              aria-keyshortcuts={props.digits ? String(index + 1) : undefined}
              aria-expanded={option.command === undefined ? undefined : pressed === option.key}
              onClick={(event) => (props.isStray(event) ? undefined : press(index))}
            >
              <span className="min-w-0 flex-1 text-start text-sm wrap-anywhere">
                <span dir={textDirection(option.shortLabel ?? option.label)}>
                  {option.shortLabel ?? option.label}
                </span>
                {question.wouldPick === option.key ? (
                  <span className="ms-2 font-normal text-xs">{gt`Suggested`}</span>
                ) : null}
                {option.effect ? (
                  <span
                    dir={textDirection(option.effect)}
                    className="block font-normal text-xs leading-5"
                  >
                    {option.effect}
                  </span>
                ) : null}
              </span>
              {answer.busy && pressed === option.key ? (
                <Spinner className="size-4 shrink-0" />
              ) : chosen === option ? (
                <CheckIcon aria-hidden className="size-4 shrink-0" />
              ) : props.digits ? (
                <span className="invisible shrink-0 group-focus-within/item:visible pointer-coarse:hidden">
                  <Kbd variant="inherit" aria-hidden>
                    {index + 1}
                  </Kbd>
                </span>
              ) : null}
            </Button>
          </li>
        ))}
      </ul>
      {chosen?.command === undefined ? null : (
        <div role="status" className="space-y-2 px-3">
          <p className="text-sm">{gt`To answer “${{ answer: chosen.label }}”, run this in a terminal:`}</p>
          <CommandBlock
            command={chosen.command}
            className="[&>span]:wrap-anywhere [&>span]:whitespace-normal"
          />
        </div>
      )}
    </>
  );
}

/**
 * What a question is about and its answers, without the question itself. It fills the width of the
 * card it stands in and brings its own side padding.
 */
export function QuestionDetail(props: {
  question: InboxQuestion;
  answer: QuestionAnswer;
  /** The part of the question that its heading leaves out. */
  rest?: string;
  environmentName?: string | null;
  /** Whether the number keys answer it. */
  digits?: boolean;
  /** Whether it opened because the one before it was answered. */
  openedByItself?: boolean;
  /** Nobody can act on it yet, so its answers stay out of sight until asked for. */
  later?: boolean;
}) {
  const { question, answer, rest = "", digits = false, later = false } = props;
  const { environmentId, earlier, fallback, open } = question;
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const navigate = useNavigate();
  const openLink = useOpenLink(null);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const now = Date.parse(`${useNowMinute()}:00Z`);

  const [shownAt] = useState(() => performance.now());
  const isStray = (event: MouseEvent) =>
    props.openedByItself === true && event.timeStamp - shownAt < STRAY_TAP_MS;

  const [early, setEarly] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const answerEarly = () => {
    flushSync(() => setEarly(true));
    root.current?.querySelector<HTMLElement>("ul button")?.focus();
  };
  const answers =
    answer.readOnly || question.options.length === 0
      ? "none"
      : later && !early
        ? "folded"
        : "shown";

  const openThread = (threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });

  const count = question.threadCount;
  const [thread] = question.threads;
  const slug = question.initiativeSlug;
  const source =
    thread === undefined ? (
      slug ? (
        <InlineButton
          tone="muted"
          touchTarget="padded"
          className="min-w-0 shrink"
          onClick={() => void navigate({ to: "/board", search: { environmentId, slug } })}
        >
          <SquareKanbanIcon aria-hidden className="me-1 size-3.5 shrink-0" />
          <span className="truncate">{gt`Open board “${{ name: question.initiative ?? slug }}”`}</span>
        </InlineButton>
      ) : null
    ) : count === 1 ? (
      <InlineButton
        tone="muted"
        touchTarget="padded"
        className="min-w-0 shrink"
        onClick={() => openThread(thread.threadId)}
      >
        <MessageSquareIcon aria-hidden className="me-1 size-3.5 shrink-0" />
        <span className="truncate">{gt`Open chat “${{ name: thread.title }}”`}</span>
      </InlineButton>
    ) : (
      <Menu>
        <MenuTrigger render={<InlineButton tone="muted" touchTarget="padded" />}>
          <MessageSquareIcon aria-hidden className="me-1 size-3.5" />
          {gt`${plural(
            { count },
            { one: part`Open ${{ count }} chat`, other: part`Open one of ${{ count }} chats` },
          )}`}
        </MenuTrigger>
        <MenuPopup align="start">
          {question.threads.map(({ threadId, title }) => (
            <MenuItem key={threadId} onClick={() => openThread(threadId)}>
              {title}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    );

  const silence =
    question.waitsFor !== undefined
      ? gt`Nothing to do yet. This comes after ${{ step: question.waitsFor }}.`
      : fallback && Date.parse(fallback.at) > now
        ? gt`If you don't answer, “${{ answer: fallback.label }}” is picked (${{
            time: formatUpcomingTimestamp(fallback.at, timestampFormat, now, undefined, m),
          }}).`
        : later
          ? gt`Nothing to do yet. This comes after the build.`
          : gt`Nothing is decided until you answer.`;

  // Offline, the answer may have been picked by now without this page hearing of it.
  const mayBeDecided = answer.offline && fallback !== undefined && Date.parse(fallback.at) <= now;
  const closing = [
    later ||
    mayBeDecided ||
    question.accountAsk ||
    (fallback === undefined && SAYS_WHAT_SILENCE_DOES.test(question.question))
      ? null
      : silence,
    question.final && !question.accountAsk && answers === "shown"
      ? gt`An answer can't be undone.`
      : null,
    question.source === "call" && thread && answers === "shown"
      ? gt`To say more, write in its chat.`
      : null,
    answer.offline && !answer.readOnly
      ? gt`You can answer once this machine is back online.`
      : null,
  ].filter((line) => line !== null);

  return (
    <div ref={root} className="space-y-3 pb-3 pointer-coarse:pb-1">
      {later ? <p className="px-3 text-sm wrap-anywhere">{silence}</p> : null}
      {rest ||
      question.accountAsk ||
      question.why ||
      question.changed ||
      earlier ||
      question.estimateUsd !== null ? (
        <div className="space-y-2 px-3 text-foreground/90 text-sm wrap-anywhere">
          {question.accountAsk ? <AccountAskDetails {...question.accountAsk} /> : null}
          {rest ? (
            <p className="whitespace-pre-wrap" dir={textDirection(rest)}>
              {rest}
            </p>
          ) : null}
          {question.why ? (
            <p className="whitespace-pre-wrap" dir={textDirection(question.why)}>
              {question.why}
            </p>
          ) : null}
          {question.changed ? <p>{gt`What is new: ${{ change: question.changed }}`}</p> : null}
          {question.estimateUsd === null ? null : (
            <p>
              {gt`Costs up to ${{
                amount: new Intl.NumberFormat(locale, {
                  style: "currency",
                  currency: "USD",
                }).format(question.estimateUsd),
              }}.`}
            </p>
          )}
          {earlier ? (
            <p>
              {gt`You said on ${{
                date: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(
                  new Date(earlier.at),
                ),
              }}:`}{" "}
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
        </div>
      ) : null}
      {open ? (
        <div className="px-3">
          <Button
            size="multiline"
            className="max-w-full wrap-anywhere max-sm:w-full max-sm:justify-center"
            onClick={() =>
              void openLink(open.url).catch(() =>
                toastManager.add({ type: "error", title: gt`Could not open the link` }),
              )
            }
          >
            <ExternalLinkIcon aria-hidden />
            {open.label ?? gt`Open the page`}
          </Button>
        </div>
      ) : null}
      {answers !== "shown" ? null : question.accountAsk ? (
        <div className="px-3">
          <AccountAskAnswers
            disabled={answer.busy || answer.offline}
            isStray={isStray}
            onAnswer={(allow, reason) => answer.answer(allow ? "allow" : "no", reason)}
          />
        </div>
      ) : (
        <Answers question={question} answer={answer} digits={digits} isStray={isStray} />
      )}
      {answer.problem ? (
        <p
          role="alert"
          className="px-3 text-destructive-foreground text-sm whitespace-pre-wrap wrap-anywhere"
        >
          {answer.problem}
        </p>
      ) : null}
      {closing.length > 0 ? (
        <p className="px-3 text-muted-foreground text-xs wrap-anywhere">{closing.join(" ")}</p>
      ) : null}
      <div className="flex items-center justify-between gap-x-4 px-3 text-muted-foreground text-xs max-sm:flex-wrap pointer-coarse:-mt-2 pointer-coarse:gap-x-1 pointer-coarse:px-1.5">
        <span className="flex min-w-0 max-w-full items-center gap-x-4 pointer-coarse:gap-x-1">
          {source}
          {props.environmentName ? (
            <span className="min-w-0 truncate">{props.environmentName}</span>
          ) : null}
        </span>
        {answer.readOnly ? null : (
          <span className="flex shrink-0 items-center gap-x-4 pointer-coarse:gap-x-1">
            {answers === "folded" ? (
              <InlineButton tone="muted" touchTarget="padded" onClick={answerEarly}>
                {gt`Answer it early`}
              </InlineButton>
            ) : null}
            {question.cannotClose ? null : (
              <InlineButton
                tone="muted"
                touchTarget="padded"
                disabled={answer.busy || answer.offline}
                onClick={(event) => (isStray(event) ? undefined : answer.drop())}
              >
                {later ? gt`No longer needed` : gt`Close without answering`}
              </InlineButton>
            )}
          </span>
        )}
      </div>
    </div>
  );
}
