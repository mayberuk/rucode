import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  IssueTrackerKind,
  type EnvironmentId,
  type Note,
  type NoteAnswerInput,
  type NoteAsk,
  type NoteHistoryEntry,
  type NoteKind,
  type NoteSource,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon, MessageSquareIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useAssetUrls } from "~/assets/assetUrls";
import { Alert, AlertAction, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button, InlineButton } from "~/components/ui/button";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Skeleton } from "~/components/ui/skeleton";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { useProjects, useThreadShell } from "~/state/entities";

import { NoteAnswers } from "./NoteAnswers";
import { noteAttachmentResource } from "./noteAttachmentAsset";
import { NoteKindBadge, NoteKindMenu } from "./NoteKindMenu";
import { NoteImageStrip } from "./NoteImageStrip";
import { NoteReminderMenu, type NoteReminder } from "./NoteReminderMenu";
import { NoteStatusMark, useNoteStatusLabel } from "./NoteStatusMark";
import { noteButtons, noteProjectId, type NoteButton } from "./noteTicket.logic";

export interface NoteTicketActions {
  setKind?: (kind: NoteKind) => void;
  start: () => void;
  stop: () => void;
  close: () => void;
  reopen: () => void;
  setComesBack: (value: NoteReminder) => void;
  answer: (value: Pick<NoteAnswerInput, "question" | "answer">) => void;
  openThread: () => void;
  openBuilt: () => void;
  openSource: (source: NoteSource, said: string) => void;
}

const HIGHLIGHT_MS = 1_000;
const NOTES_TRACKER = IssueTrackerKind.make("notes");

/** The buttons that only show something, which never set `pending`. */
const OPENING: ReadonlyArray<NoteButton> = ["openThread", "openBuilt"];

const labelClassName = "mb-1 font-medium text-muted-foreground text-xs";

interface Answered {
  readonly key: string;
  readonly question: string;
  readonly line: NoteAsk["line"];
  readonly text: string;
}

export function useNoteDate() {
  const locale = useFormattingLocale();
  return (at: string) =>
    new Date(at).toLocaleDateString(locale, {
      calendar: "gregory",
      month: "short",
      day: "numeric",
    });
}

/**
 * One note written up as a ticket. It makes no server call: `pending` is set while an action
 * runs, which disables the button that was pressed, and `error` is that action's failure.
 */
export function NoteTicket(props: {
  note: Note;
  environmentId: EnvironmentId;
  pending: string | null;
  error: string | null;
  actions: NoteTicketActions;
  afterChoices: ReadonlyArray<{ readonly key: string; readonly title: string }>;
  /** Replaces the status buttons. */
  footer?: ReactNode;
  /** A way out of `error`, beside it. */
  errorAction?: ReactNode;
  /** This client may read notes but not change them. */
  readOnly?: boolean;
}) {
  const { note, environmentId, actions, readOnly = false } = props;
  const gt = useGT();
  const statusLabel = useNoteStatusLabel();
  const formatDate = useNoteDate();
  const small = useMediaQuery("max-sm");
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [pressed, setPressed] = useState<{ key: string; button: string } | null>(null);
  const [answered, setAnswered] = useState<Answered | null>(null);
  const workThread = useThreadShell(
    note.picked === null ? null : scopeThreadRef(environmentId, note.picked.threadId),
  );

  // A remounted ticket has no record of the press, so the action's own name stands in.
  const busyButton =
    props.pending === null ? null : pressed?.key === note.key ? pressed.button : props.pending;
  // Only the first press is the action `pending` belongs to.
  const press = (button: string) => {
    if (props.pending === null) setPressed({ key: note.key, button });
  };

  const { writeUp, ask, built } = note;
  const changedLine =
    answered !== null &&
    answered.key === note.key &&
    answered.question !== ask?.question &&
    writeUp?.[answered.line] === answered.text
      ? answered.line
      : null;

  const lines = writeUp
    ? [
        {
          line: "gist" as const,
          label: writeUp.kind === "idea" ? gt`The idea` : gt`What happens`,
        },
        { line: "want" as const, label: gt`What you want` },
        { line: "where" as const, label: gt`Where` },
      ].filter(({ line }) => writeUp[line] !== "")
    : [];
  const hasWriteUp = writeUp !== null && (lines.length > 0 || writeUp.done.length > 0);
  const ticked = note.status === "closed" && built !== null;

  const buttonLabels: Record<NoteButton, string> = {
    start: gt`Start it`,
    close: gt`Close it`,
    openThread: gt`Open the thread`,
    stop: gt`Stop it`,
    openBuilt: gt`Try it`,
    reopen: gt`Reopen`,
  };
  const single = props.footer === undefined;
  const buttons = single
    ? noteButtons(note).filter((button) => !readOnly || OPENING.includes(button))
    : [];

  const fade = small && single;
  const body = (
    <div
      className={cn(
        "px-4.5 pt-1 pb-7 wrap-anywhere sm:px-6",
        !fade && "min-h-0 flex-1 overflow-y-auto",
      )}
    >
      <h2 tabIndex={-1} className="text-pretty font-semibold text-lg outline-none">
        {note.title}
      </h2>

      <div
        className={cn(
          "mt-3 flex min-h-7 flex-wrap items-center gap-y-2 text-sm",
          single && writeUp ? "gap-x-3" : "gap-x-4.5",
        )}
      >
        <span className="inline-flex items-center gap-2">
          <NoteStatusMark status={note.status} />
          <span className="font-medium">{statusLabel(note)}</span>
          {note.status === "picked-up" && note.brokeAgain !== null ? (
            <span className="text-muted-foreground">{gt`Started by itself`}</span>
          ) : null}
          {note.status === "open" && note.repeatOf?.state === "held-twice" ? (
            <span className="text-muted-foreground">{gt`The fix didn't hold twice`}</span>
          ) : null}
        </span>
        {writeUp && single ? (
          !readOnly && note.status !== "closed" && actions.setKind ? (
            <NoteKindMenu
              kind={writeUp.kind}
              disabled={props.pending !== null}
              onChange={actions.setKind}
            />
          ) : (
            <NoteKindBadge kind={writeUp.kind} />
          )
        ) : null}
        {note.status === "picked-up" && workThread ? (
          <Button variant="secondary" size="sm-multiline" onClick={() => actions.openThread()}>
            <MessageSquareIcon />
            {workThread.title}
          </Button>
        ) : null}
        {note.status === "closed" && built !== null ? (
          <Badge variant="secondary" size="control">
            {/^#\d+$/.test(built.label) ? <PullRequestGlyph.pullRequest aria-hidden /> : null}
            {built.label}
          </Badge>
        ) : null}
        {note.status === "open" && !note.filling && !readOnly ? (
          <NoteReminderMenu
            key={note.key}
            comesBack={note.comesBack}
            someday={note.someday}
            afterChoices={props.afterChoices.filter((choice) => choice.key !== note.key)}
            busy={busyButton === "comesBack"}
            onChange={(value) => {
              press("comesBack");
              actions.setComesBack(value);
            }}
          />
        ) : null}
      </div>

      {note.blocks && note.status !== "closed" ? (
        <section className="mt-4 text-sm">
          <h3 className={labelClassName}>{gt({ context: "note" })`Blocks`}</h3>
          <p className="text-pretty">{note.blocks}</p>
        </section>
      ) : null}

      <section className="mt-6">
        <h3 className={cn(labelClassName, "mb-2")}>
          {note.source?.by === "agent" ? gt`An agent said` : gt`You said`}
        </h3>
        {note.said === "" ? null : (
          <blockquote className="rounded-2xl bg-message px-3.5 py-3 text-message-foreground text-sm leading-relaxed whitespace-pre-wrap">
            {note.said}
          </blockquote>
        )}
        <NoteImages note={note} environmentId={environmentId} />
        <div className="mt-2 flex flex-wrap items-center gap-2.5 text-muted-foreground text-xs">
          {note.source === null ? null : (
            <SourceButton source={note.source} said={note.said} actions={actions} />
          )}
          <span>{formatDate(note.source?.at ?? note.created)}</span>
        </div>
        {note.also.map((repeat) => (
          <Repeat key={repeat.key} repeat={repeat} actions={actions} />
        ))}
      </section>

      <div className="mt-6 flex flex-col gap-4.5 border-border border-t pt-5.5 text-sm">
        {note.filling ? (
          <div data-note-agent role="status" aria-label={gt`Filling in`} className="space-y-2.5">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-3.5 w-full" />
            <Skeleton className="h-3.5 w-2/3" />
          </div>
        ) : single && note.outdated ? (
          <p role="status">{gt`The agent hasn’t updated this note yet.`}</p>
        ) : hasWriteUp ? (
          <div data-note-agent className="flex flex-col gap-4.5">
            {lines.map(({ line, label }) => (
              <section key={line}>
                <h3 className={labelClassName}>{label}</h3>
                <p className="text-pretty">
                  <WriteUpLine
                    text={writeUp[line]}
                    changed={changedLine === line}
                    highlight={!reducedMotion}
                    onShown={setAnswered}
                  />
                </p>
              </section>
            ))}
            {writeUp.done.length === 0 ? null : (
              <section>
                <h3 className={labelClassName}>{gt`Done when`}</h3>
                <ul>
                  {writeUp.done.map((check, index) => (
                    // oxlint-disable-next-line react/no-array-index-key -- two lines can read the same
                    <li key={index} className="flex gap-2.5 py-0.5">
                      <span className="mt-0.5 flex size-3.75 shrink-0 items-center justify-center rounded-sm border border-muted-foreground/50">
                        {ticked ? (
                          <>
                            <CheckIcon aria-hidden className="size-3 text-success" />
                            <span className="sr-only">{gt({
                              context: "checklist item",
                            })`Done`}</span>
                          </>
                        ) : null}
                      </span>
                      <span>{check}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        ) : null}

        {ask !== null &&
        !note.filling &&
        !note.outdated &&
        note.status !== "closed" &&
        !readOnly ? (
          <NoteAnswers
            ask={ask}
            disabledAnswer={
              busyButton?.startsWith("answer:") ? busyButton.slice("answer:".length) : null
            }
            onAnswer={(label) => {
              const picked = ask.answers.find((answer) => answer.label === label);
              if (!picked) return;
              press(`answer:${label}`);
              setAnswered({
                key: note.key,
                question: ask.question,
                line: ask.line,
                text: picked.text,
              });
              actions.answer({ question: ask.question, answer: label });
            }}
          />
        ) : null}

        <NoteHistory note={note} />
      </div>
    </div>
  );
  return (
    <article className="flex h-full min-h-0 flex-col text-foreground">
      {fade ? (
        <ScrollArea observeContent scrollFade>
          {body}
        </ScrollArea>
      ) : (
        body
      )}
      {single && buttons.length === 0 && props.error === null ? null : (
        <footer className="shrink-0 border-border border-t pb-safe">
          <div className="flex flex-col gap-2 px-4.5 pt-3 pb-5 sm:px-6">
            {props.error === null ? null : (
              <Alert variant="error" size="compact">
                <AlertDescription>{props.error}</AlertDescription>
                {props.errorAction ? <AlertAction>{props.errorAction}</AlertAction> : null}
              </Alert>
            )}
            {props.footer ?? (
              <div className="flex flex-wrap gap-2">
                {buttons.map((button, index) => (
                  <Button
                    key={button}
                    size="lg"
                    variant={index === 0 ? "default" : "secondary"}
                    className={index === 0 ? "flex-[1.4]" : "flex-1"}
                    disabled={busyButton === button}
                    onClick={() => {
                      if (!OPENING.includes(button)) press(button);
                      actions[button]();
                    }}
                  >
                    {buttonLabels[button]}
                  </Button>
                ))}
              </div>
            )}
          </div>
        </footer>
      )}
    </article>
  );
}

function SourceButton(props: { source: NoteSource; said: string; actions: NoteTicketActions }) {
  const gt = useGT();
  return (
    <Button
      variant="secondary"
      size="sm-multiline"
      onClick={() => props.actions.openSource(props.source, props.said)}
    >
      <MessageSquareIcon />
      {props.source.threadTitle || gt`Open the thread`}
    </Button>
  );
}

function Repeat(props: { repeat: Note["also"][number]; actions: NoteTicketActions }) {
  const gt = useGT();
  const formatDate = useNoteDate();
  const [shown, setShown] = useState(false);
  const { text, source, at } = props.repeat;
  const date = formatDate(at);
  return (
    <div className="mt-2 text-muted-foreground text-xs">
      <div className="flex items-center gap-1.5">
        <InlineButton tone="muted" aria-expanded={shown} onClick={() => setShown(!shown)}>
          {source?.threadTitle
            ? gt`Also ${{ date }}, in ${{ thread: source.threadTitle }}`
            : gt`Also ${{ date }}`}
        </InlineButton>
        {source === null ? null : (
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label={
              source.threadTitle ? gt`Open ${{ thread: source.threadTitle }}` : gt`Open the thread`
            }
            onClick={() => props.actions.openSource(source, text)}
          >
            <MessageSquareIcon />
          </Button>
        )}
      </div>
      {shown ? <p className="mt-1 whitespace-pre-wrap">{text}</p> : null}
    </div>
  );
}

function NoteImages(props: { note: Note; environmentId: EnvironmentId }) {
  const { attachments } = props.note;
  const projectId = noteProjectId(useProjects(), props.environmentId);
  const images =
    projectId === undefined ? [] : attachments.filter((file) => file.mimeType.startsWith("image/"));
  const urls = useAssetUrls(
    props.environmentId,
    images.map((file) =>
      noteAttachmentResource(
        {
          projectId: projectId!,
          tracker: NOTES_TRACKER,
          host: "notes",
          scope: "notes",
          key: file.key,
        },
        file.name,
      ),
    ),
  );
  if (attachments.length === 0) return null;
  return (
    <div className="mt-2">
      <NoteImageStrip
        items={attachments.map((file) => ({
          id: `${file.key}/${file.name}`,
          name: file.name,
          src: urls[images.indexOf(file)] ?? null,
          status: "ready",
        }))}
      />
    </div>
  );
}

/** Takes focus when an answer rewrites it, as the pressed answer is gone by then. */
function WriteUpLine(props: {
  text: string;
  changed: boolean;
  highlight: boolean;
  onShown: (value: null) => void;
}) {
  const { changed, onShown } = props;
  const ref = useRef<HTMLSpanElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus and scroll, and runs a timer, once the rewritten line arrives
  useEffect(() => {
    if (!changed) return;
    ref.current?.focus({ preventScroll: true });
    ref.current?.scrollIntoView({ block: "nearest" });
    const timer = setTimeout(() => onShown(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [changed, onShown]);
  const lit = changed && props.highlight;
  return (
    <span
      ref={ref}
      tabIndex={-1}
      data-lit={lit ? "" : undefined}
      className={cn(
        "rounded-sm outline-none transition-[background-color] duration-200 motion-reduce:transition-none",
        lit && "bg-info/25",
      )}
    >
      {props.text}
    </span>
  );
}

export function NoteHistory({ note }: { note: Note }) {
  const gt = useGT();
  const formatDate = useNoteDate();
  const events: Record<NoteHistoryEntry["event"], string> = {
    opened: gt({ context: "note history" })`Opened`,
    "picked-up": gt({ context: "note status" })`Picked up`,
    closed: gt({ context: "note status" })`Closed`,
    reopened: gt({ context: "note history" })`Opened again`,
    "broke-again": gt`Started by itself`,
    stopped: gt({ context: "note history" })`Stopped`,
  };

  return (
    <section>
      <h3 className={labelClassName}>{gt`History`}</h3>
      <ul>
        {note.history.map((entry) => (
          <li
            key={`${entry.at}:${entry.event}`}
            className="grid grid-cols-[minmax(--spacing(24),max-content)_1fr] gap-x-3"
          >
            <span>{events[entry.event]}</span>
            <time dateTime={entry.at} className="text-muted-foreground tabular-nums">
              {formatDate(entry.at)}
            </time>
          </li>
        ))}
      </ul>
    </section>
  );
}
