import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Note, NoteSource } from "@t3tools/contracts/note";
import { useBlocker } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { NOTE_ACTION_DEADLINE_MS, settleWithin } from "~/components/issue/noteSelection.logic";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { Button } from "~/components/ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import { Skeleton } from "~/components/ui/skeleton";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { registerCommands } from "~/shortcuts/dispatcher";

import type { NoteReminder } from "./NoteReminderMenu";
import { useNoteStatusLabel } from "./NoteStatusMark";
import { NoteTicket, type NoteTicketActions } from "./NoteTicket";

interface FiveAtATimeEntry {
  readonly environmentId: EnvironmentId;
  readonly note: Note;
}

type FiveAtATimeBatch =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly retry: () => void }
  | { readonly status: "ready"; readonly notes: ReadonlyArray<FiveAtATimeEntry> };

/** `signal` aborts once the screen stops waiting for the server. */
type Command<A> = Promise<AtomCommandResult<A, unknown>>;

const MOVE_ON_MS = 700;

const FIRST_STEP = {
  index: 0,
  pending: null as string | null,
  error: null as string | null,
  movingOn: false,
};

const focusTicketTitle = (node: HTMLElement | null) =>
  node?.querySelector("h2")?.focus({ preventScroll: true });
const focusNode = (node: HTMLElement | null) => node?.focus({ preventScroll: true });

export function FiveAtATime(props: {
  batch: FiveAtATimeBatch;
  afterChoices: ReadonlyArray<{ readonly key: string; readonly title: string }>;
  onStart: (entry: FiveAtATimeEntry, signal: AbortSignal) => Command<Note>;
  onLater: (entry: FiveAtATimeEntry, signal: AbortSignal) => Command<unknown>;
  onClose: (entry: FiveAtATimeEntry, signal: AbortSignal) => Command<Note>;
  onComesBack: (entry: FiveAtATimeEntry, value: NoteReminder, signal: AbortSignal) => Command<Note>;
  onAnswer: (
    entry: FiveAtATimeEntry,
    value: Parameters<NoteTicketActions["answer"]>[0],
    signal: AbortSignal,
  ) => Command<Note>;
  onOpenThread: (entry: FiveAtATimeEntry) => void;
  onOpenSource: (entry: FiveAtATimeEntry, source: NoteSource, said: string) => void;
  /** Leaves the screen. It must not navigate back itself. */
  onDone: () => void;
}) {
  const { batch, onDone } = props;
  const gt = useGT();
  const statusLabel = useNoteStatusLabel();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [entries, setEntries] = useState<ReadonlyArray<FiveAtATimeEntry> | null>(null);
  const [step, setStep] = useState(FIRST_STEP);
  // State is too late to stop a second press in the same frame.
  const busy = useRef(false);

  // Taken once: a later reload or lost connection must not change the tickets on screen.
  if (entries === null && batch.status === "ready") setEntries(batch.notes);

  const advance = useStableCallback(() => {
    busy.current = false;
    setStep(({ index }) => ({ ...FIRST_STEP, index: index + 1 }));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer that shows the result before the next ticket
  useEffect(() => {
    if (!step.movingOn) return;
    const timer = setTimeout(advance, MOVE_ON_MS);
    return () => clearTimeout(timer);
  }, [step.movingOn, advance]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a window keydown listener for Escape
  useEffect(
    () =>
      registerCommands(
        {},
        {
          observe: (event, consumed) => {
            if (consumed || event.repeat || event.isComposing || event.key !== "Escape") return;
            event.preventDefault();
            onDone();
          },
        },
      ),
    [onDone],
  );

  // A back that stays on this path belongs to the caller's own history entry.
  useBlocker({
    shouldBlockFn: ({ action, current, next }) => {
      if (action !== "BACK" || current.pathname === next.pathname) return false;
      onDone();
      return true;
    },
    enableBeforeUnload: false,
  });

  const run = async <A,>(
    name: string,
    command: (signal: AbortSignal) => Command<A>,
    onSuccess: (value: A) => void,
  ) => {
    if (busy.current) return;
    busy.current = true;
    setStep((current) => ({ ...current, pending: name, error: null }));
    const controller = new AbortController();
    const settled = await settleWithin(() => command(controller.signal), NOTE_ACTION_DEADLINE_MS);
    let failure: unknown;
    if (settled.status === "ok") {
      if (settled.value._tag === "Success") return onSuccess(settled.value.value);
      failure = squashAtomCommandFailure(settled.value);
    } else if (settled.status === "failed") {
      failure = settled.error;
    } else {
      controller.abort();
      failure = gt`The server did not answer.`;
    }
    busy.current = false;
    const error = readableFailure(failure, gt`Could not save that. Try again.`);
    setStep((current) => ({ ...current, pending: null, error }));
  };

  const total = entries?.length ?? 0;
  const entry = entries?.[step.index];

  const keep = (note: Note) =>
    setEntries(
      (list) =>
        list?.map((item, index) => (index === step.index ? { ...item, note } : item)) ?? list,
    );
  const moveOn = (note: Note) => {
    keep(note);
    if (reducedMotion) advance();
    else setStep((current) => ({ ...current, movingOn: true }));
  };
  const stay = (note: Note, error: string | null = null) => {
    keep(note);
    busy.current = false;
    setStep((current) => ({ ...current, pending: null, error }));
  };
  // A start can succeed and still leave the note unstarted, or answer with the note it joined.
  const afterStart = (note: Note) =>
    note.status === "picked-up" ? moveOn(note) : stay(note, gt`Could not start a thread`);

  let content;
  if (entries === null) {
    content =
      batch.status === "failed" ? (
        <Empty role="alert">
          <EmptyHeader>
            <EmptyTitle>{gt`Could not load notes`}</EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={batch.retry}>{gt`Try again`}</Button>
          </EmptyContent>
        </Empty>
      ) : (
        <div
          role="status"
          aria-label={gt`Loading notes`}
          className="space-y-3 rounded-2xl bg-card p-6"
        >
          <Skeleton className="h-5 w-3/4" />
          <Skeleton className="h-3.5 w-24" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-3.5 w-2/3" />
        </div>
      );
  } else if (entry === undefined) {
    content = (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>
            <h2 ref={focusNode} tabIndex={-1} className="outline-none">
              {gt`Done for now`}
            </h2>
          </EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          <Button onClick={onDone}>{gt`Back to notes`}</Button>
        </EmptyContent>
      </Empty>
    );
  } else {
    const current = step.index + 1;
    // Not `disabled`: focus has to stay on the pressed button if the action fails.
    const locked = step.pending !== null || undefined;
    content = (
      <>
        <div className="flex items-center gap-1.5 pb-3">
          <div data-progress aria-hidden className="flex flex-1 items-center gap-1.5">
            {entries.map((item, index) => {
              const state =
                index < step.index ? "done" : index === step.index ? "current" : "ahead";
              return (
                <i
                  key={`${item.environmentId}:${item.note.key}`}
                  data-progress-step={state}
                  className={cn(
                    "h-1 flex-1 rounded-full transition-colors duration-150 motion-reduce:transition-none",
                    state === "done" && "bg-foreground/55",
                    state === "current" && "h-1.5 bg-foreground",
                    state === "ahead" && "bg-foreground/16",
                  )}
                />
              );
            })}
          </div>
          <span className="whitespace-nowrap ps-2 text-muted-foreground text-xs tabular-nums">
            {gt`${{ current }} of ${{ total }}`}
          </span>
        </div>
        <p role="status" className="sr-only">
          {step.movingOn ? statusLabel(entry.note) : null}
        </p>
        <div
          key={`${entry.environmentId}:${entry.note.key}`}
          ref={focusTicketTitle}
          className="min-h-0 flex-1 overflow-hidden rounded-2xl bg-card pt-4 motion-safe:animate-step-in"
        >
          <NoteTicket
            note={entry.note}
            environmentId={entry.environmentId}
            pending={step.pending}
            error={step.error}
            afterChoices={props.afterChoices}
            actions={{
              // The footer below replaces every status button.
              start: () => {},
              stop: () => {},
              close: () => {},
              reopen: () => {},
              openBuilt: () => {},
              setComesBack: (value) =>
                void run("comesBack", (signal) => props.onComesBack(entry, value, signal), stay),
              answer: (value) =>
                void run(
                  `answer:${value.answer}`,
                  (signal) => props.onAnswer(entry, value, signal),
                  stay,
                ),
              openThread: () => props.onOpenThread(entry),
              openSource: (source, said) => props.onOpenSource(entry, source, said),
            }}
            footer={
              <div className="flex flex-wrap gap-2">
                <Button
                  size="lg"
                  className="flex-[1.4]"
                  aria-disabled={locked}
                  onClick={() =>
                    void run("start", (signal) => props.onStart(entry, signal), afterStart)
                  }
                >
                  {gt`Start it`}
                </Button>
                <Button
                  size="lg"
                  variant="secondary"
                  className="flex-1"
                  aria-disabled={locked}
                  onClick={() =>
                    void run("later", (signal) => props.onLater(entry, signal), advance)
                  }
                >
                  {gt`Later`}
                </Button>
                <Button
                  size="lg"
                  variant="secondary"
                  className="flex-1"
                  aria-disabled={locked}
                  onClick={() =>
                    void run("close", (signal) => props.onClose(entry, signal), moveOn)
                  }
                >
                  {gt`Close it`}
                </Button>
              </div>
            }
          />
        </div>
      </>
    );
  }

  return (
    <section
      aria-label={gt`Review five at a time`}
      className="flex h-full min-h-0 w-full min-w-0 flex-col bg-background text-foreground"
    >
      <WorkspacePageHeader electron={isElectron}>
        <Button
          size="icon-sm"
          variant="ghost-muted"
          className="[-webkit-app-region:no-drag]"
          aria-label={gt`Back`}
          onClick={onDone}
        >
          <ArrowLeftIcon />
        </Button>
        <h1 className="truncate font-medium text-sm">{gt`Review five at a time`}</h1>
      </WorkspacePageHeader>
      <div className="mx-auto flex min-h-0 w-full max-w-160 flex-1 flex-col px-4 pb-4">
        {content}
      </div>
    </section>
  );
}
