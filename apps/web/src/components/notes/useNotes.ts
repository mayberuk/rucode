import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  isAtomCommandOutcomeUnknown,
  isAwaitingAnswer,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  NoteError,
  type EnvironmentId,
  type Note,
  type NoteAnswerInput,
  type NoteEditInput,
  type NoteSetStatusInput,
  type NoteComesBackInput,
  type NoteRow,
  type NotesListResult,
  type ProjectId,
  WS_METHODS,
} from "@t3tools/contracts";
import { compareNotes, pickFive, type NoteTab } from "@t3tools/shared/noteList";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react";
import { useContext, useState } from "react";

import { resolveNoteCaptureTarget } from "~/components/issue/noteCapture.logic";
import { NOTE_ACTION_DEADLINE_MS, settleWithin } from "~/components/issue/noteSelection.logic";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { toastManager } from "~/components/ui/toast";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { refreshIssueLists } from "~/state/issues";
import { NOTE_JOIN_LIMIT, noteEnvironment } from "~/state/notes";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import type { NoteReminder } from "./NoteReminderMenu";

const UNDO_MS = 6_000;

export interface NoteRef {
  readonly environmentId: EnvironmentId;
  readonly key: string;
}

export interface ListedNote {
  readonly environmentId: EnvironmentId;
  readonly row: NoteRow;
}

export const noteId = ({ environmentId, key }: NoteRef) => `${environmentId}:${key}`;

const isNoteError = Schema.is(NoteError);

export const noteErrorReason = (error: unknown) => (isNoteError(error) ? error.reason : null);

// An older server has no such method, and the only signal is this defect.
const lacksNotes = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) =>
      Cause.isDieReason(reason) &&
      [WS_METHODS.notesList, WS_METHODS.notesAdd].some((method) =>
        String(reason.defect).endsWith(`Unknown request tag: ${method}`),
      ),
  );

interface EnvironmentNotes {
  readonly environmentId: EnvironmentId;
  readonly rows: ReadonlyArray<NoteRow>;
  readonly counts: NotesListResult["counts"];
  readonly pickedUp: ReadonlyArray<{ readonly key: string; readonly title: string }>;
  /** When the oldest of its pages was read; 0 before the first answer. */
  readonly readAt: number;
  readonly pages: number;
  readonly hasMore: boolean;
  readonly failure: Cause.Cause<unknown> | null;
  readonly isReading: boolean;
  readonly isAwaiting: boolean;
}

interface NotesTarget {
  readonly tab: NoteTab;
  readonly today: string;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly pages: number;
  }>;
}

const pageAtom = (
  environmentId: EnvironmentId,
  { tab, today }: Pick<NotesTarget, "tab" | "today">,
  cursor: string | null,
) =>
  noteEnvironment.list({
    environmentId,
    input: { tab, today, ...(cursor === null ? {} : { cursor }) },
  });

const listingAtom = Atom.family((target: string) =>
  Atom.make((get): ReadonlyArray<EnvironmentNotes> => {
    const { environments, ...input } = JSON.parse(target) as NotesTarget;
    const before = Option.getOrUndefined(get.self<ReadonlyArray<EnvironmentNotes>>());
    return environments.map(({ environmentId, pages: wanted }): EnvironmentNotes => {
      const rows = new Map<string, NoteRow>();
      let pickedUp: EnvironmentNotes["pickedUp"] = [];
      let counts: NotesListResult["counts"];
      let readAt = 0;
      let pages = 0;
      let failure: EnvironmentNotes["failure"] = null;
      let isReading = false;
      let isAwaiting = false;
      let cursor: string | null = null;
      while (pages < wanted && (pages === 0 || cursor !== null)) {
        const result: AsyncResult.AsyncResult<NotesListResult, unknown> = get(
          pageAtom(environmentId, input, cursor),
        );
        isReading ||= result.waiting;
        isAwaiting ||= isAwaitingAnswer(result);
        if (result._tag === "Failure") failure ??= result.cause;
        const success: AsyncResult.Success<NotesListResult, unknown> | undefined =
          result._tag === "Failure"
            ? Option.getOrUndefined(result.previousSuccess)
            : result._tag === "Success"
              ? result
              : undefined;
        if (success === undefined) break;
        for (const row of success.value.rows) if (!rows.has(row.key)) rows.set(row.key, row);
        if (pages === 0) {
          pickedUp = success.value.pickedUp;
          counts = success.value.counts;
        }
        readAt = pages === 0 ? success.timestamp : Math.min(readAt, success.timestamp);
        cursor = success.value.nextCursor;
        pages += 1;
      }
      const state = { failure, isReading, isAwaiting };
      // A changed first page moves where the next one starts, which is then read again.
      const shown = before?.find((entry) => entry.environmentId === environmentId);
      if (shown !== undefined && shown.pages > pages && (pages === 0 || cursor !== null)) {
        return { ...shown, ...state };
      }
      return {
        environmentId,
        rows: [...rows.values()],
        counts,
        pickedUp,
        readAt,
        pages,
        hasMore: cursor !== null,
        ...state,
      };
    });
  }).pipe(Atom.withLabel("notes:listing")),
);

function refreshListing(registry: AtomRegistry.AtomRegistry, target: string) {
  const { environments, ...input } = JSON.parse(target) as NotesTarget;
  for (const { environmentId, pages } of environments) {
    let cursor: string | null = null;
    for (let page = 0; page < pages; page += 1) {
      const atom = pageAtom(environmentId, input, cursor);
      const next: string | null =
        AsyncResult.getOrElse(registry.get(atom), () => null)?.nextCursor ?? null;
      registry.refresh(atom);
      if (next === null) break;
      cursor = next;
    }
  }
}

/**
 * Every environment's notes in one order. A note past the last loaded one of an environment that
 * has more waits for that environment's next page, or loading it would insert rows above it.
 */
export function mergeNotes(
  environments: ReadonlyArray<Pick<EnvironmentNotes, "environmentId" | "rows" | "hasMore">>,
  tab: NoteTab,
  today: string,
): ReadonlyArray<ListedNote> {
  const compare = compareNotes(tab, today);
  const ends = environments.flatMap(({ rows, hasMore }) => {
    const last = hasMore ? rows.toSorted(compare).at(-1) : undefined;
    return last === undefined ? [] : [last];
  });
  return environments
    .flatMap(({ environmentId, rows }) => rows.map((row) => ({ environmentId, row })))
    .filter(({ row }) => ends.every((end) => compare(row, end) <= 0))
    .toSorted((a, b) => compare(a.row, b.row));
}

export type NotesConnection = "connecting" | "connected" | "disconnected";

function useNotesEnvironments() {
  const { environments, isReady } = useEnvironments();
  const capable = environments.filter(
    ({ serverConfig }) => serverConfig?.environment.capabilities.issues === true,
  );
  const connected = capable.filter(({ connection }) => connection.phase === "connected");
  const isSettling =
    !isReady ||
    environments.some(
      ({ connection, serverConfig }) =>
        connection.phase === "connecting" ||
        (connection.phase === "connected" && serverConfig === null),
    );
  const connection: NotesConnection =
    connected.length > 0 ? "connected" : isSettling ? "connecting" : "disconnected";
  return {
    all: environments,
    capable: capable.map(({ environmentId }) => environmentId),
    connected: connected.map(({ environmentId }) => environmentId),
    connection,
    isReady,
  };
}

export type NotesEnvironments = ReturnType<typeof useNotesEnvironments>;

/** An answer to `notesAdd` that the list has not been read since. */
interface AddedNote extends ListedNote {
  readonly at: number;
}

const addedRow = (note: Note): NoteRow => ({
  key: note.key,
  title: note.title,
  status: note.status,
  someday: note.someday,
  filling: note.filling,
  repository: note.repository,
  source: note.source,
  kind: note.writeUp?.kind ?? null,
  comesBack: note.comesBack,
  blocks: note.blocks,
  built: note.built,
  checking: note.repeatOf?.state === "checking",
  brokeAgain: note.brokeAgain !== null,
  heldTwice: note.repeatOf?.state === "held-twice",
  created: note.created,
  closedAt: note.closedAt,
});

/** The notes of one tab, from every environment that answers. */
export function useNotes(tab: NoteTab, today: string) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const environments = useNotesEnvironments();
  const listKey = `${tab}:${today}`;
  const [requested, setRequested] = useState({
    listKey,
    pages: new Map<EnvironmentId, number>(),
  });
  const [added, setAdded] = useState<ReadonlyArray<AddedNote>>([]);
  const pages = requested.listKey === listKey ? requested.pages : new Map<EnvironmentId, number>();
  const target = JSON.stringify({
    tab,
    today,
    environments: environments.capable.map((environmentId) => ({
      environmentId,
      pages: pages.get(environmentId) ?? 1,
    })),
  } satisfies NotesTarget);
  const listing = useAtomValue(listingAtom(target));

  // One that is not connected keeps the rows it had, and its failure is not about the notes.
  const answering = listing.filter(({ environmentId }) =>
    environments.connected.includes(environmentId),
  );
  const failed = answering.find((entry) => entry.failure !== null);
  const failure = failed?.failure ?? null;
  const offline = environments.all.filter(
    ({ environmentId }) =>
      !environments.connected.includes(environmentId) &&
      listing.some((entry) => entry.environmentId === environmentId && entry.rows.length > 0),
  );
  const isReading = answering.some((entry) => entry.isReading);
  const refresh = () => refreshListing(registry, target);
  useLiveRefresh(() => (isReading ? false : refresh()), { key: "notes" });

  const entries = listing.map((entry) => ({
    ...entry,
    // The next page of one that is not connected cannot load, so nothing may wait for it.
    hasMore: entry.hasMore && environments.connected.includes(entry.environmentId),
    rows: [
      ...(tab === "open"
        ? added.flatMap(({ environmentId, row, at }) =>
            environmentId === entry.environmentId &&
            at > entry.readAt &&
            !entry.rows.some(({ key }) => key === row.key)
              ? [row]
              : [],
          )
        : []),
      ...entry.rows,
    ],
  }));

  return {
    environments,
    listKey,
    rows: mergeNotes(entries, tab, today),
    offline: offline.map((env) => env.label),
    failedMachine: environments.all.find((env) => env.environmentId === failed?.environmentId)
      ?.label,
    counts: entries.reduce<NotesListResult["counts"]>(
      (total, entry, index) => {
        if (!total || !entry.counts) return undefined;
        return {
          yours: total.yours + entry.counts.yours + entry.rows.length - listing[index]!.rows.length,
          agents: total.agents + entry.counts.agents,
        };
      },
      { yours: 0, agents: 0 },
    ),
    pickedUpIn: (environmentId: EnvironmentId) =>
      listing.find((entry) => entry.environmentId === environmentId)?.pickedUp ?? [],
    error:
      failure === null
        ? null
        : lacksNotes(failure)
          ? gt`Update this environment's RuCode server to use notes.`
          : formatEnvironmentQueryError(failure, m),
    isReading,
    isAwaiting:
      environments.connection === "connecting" || answering.some((entry) => entry.isAwaiting),
    hasMore: entries.some((entry) => entry.hasMore),
    loadMore: () =>
      setRequested({
        listKey,
        pages: new Map(
          entries.map((entry) => [entry.environmentId, entry.pages + (entry.hasMore ? 1 : 0) || 1]),
        ),
      }),
    showAdded: (environmentId: EnvironmentId, note: Note) =>
      setAdded((current) => [...current, { environmentId, row: addedRow(note), at: Date.now() }]),
    refresh,
  };
}

export type NotesView = ReturnType<typeof useNotes>;

interface HeldNote {
  /** Null until the first answer. After that it stays, also while a newer one is read. */
  readonly note: Note | null;
  readonly readAt: number;
  readonly failure: unknown;
  readonly isReading: boolean;
}

const NO_NOTE: HeldNote = { note: null, readAt: 0, failure: null, isReading: false };
const noNoteAtom = Atom.make(NO_NOTE).pipe(Atom.withLabel("notes:held:none"));

const heldNoteAtom = Atom.family((target: string) =>
  Atom.make((get): HeldNote => {
    const { environmentId, key } = JSON.parse(target) as NoteRef;
    let current = key;
    for (let step = 0; step < NOTE_JOIN_LIMIT; step += 1) {
      const result = get(noteEnvironment.get({ environmentId, input: { key: current } }));
      const failure = result._tag === "Failure" ? Cause.squash(result.cause) : null;
      const success =
        result._tag === "Failure" ? Option.getOrUndefined(result.previousSuccess) : result;
      if (success?._tag !== "Success") {
        const before = Option.getOrElse(get.self<HeldNote>(), () => NO_NOTE);
        return { ...before, failure, isReading: result.waiting };
      }
      const note = success.value;
      if (note.joined === null) {
        return { note, readAt: success.timestamp, failure, isReading: result.waiting };
      }
      current = note.joined;
    }
    return {
      ...NO_NOTE,
      failure: new NoteError({ reason: "not_found", detail: "Joined too often." }),
    };
  }).pipe(Atom.withLabel("notes:held")),
);

/** The note an address names, or the one that holds its words since they joined. */
export function useHeldNote(ref: NoteRef | null) {
  const registry = useContext(RegistryContext);
  const held = useAtomValue(ref === null ? noNoteAtom : heldNoteAtom(JSON.stringify(ref)));
  return {
    ...held,
    refresh: () => {
      if (ref === null) return;
      for (const key of new Set([ref.key, held.note?.key ?? ref.key])) {
        registry.refresh(noteEnvironment.get({ environmentId: ref.environmentId, input: { key } }));
      }
    },
  };
}

const fiveAtom = Atom.family((target: string) =>
  Atom.make((get) => {
    const { today, environmentIds } = JSON.parse(target) as {
      readonly today: string;
      readonly environmentIds: ReadonlyArray<EnvironmentId>;
    };
    const results = environmentIds.map(
      (environmentId) =>
        [environmentId, get(noteEnvironment.five({ environmentId, input: { today } }))] as const,
    );
    if (results.some(([, result]) => result.waiting || result._tag === "Initial")) {
      return { status: "loading" } as const;
    }
    const answers = results.flatMap(([environmentId, result]) =>
      result._tag === "Success" ? [{ environmentId, notes: result.value }] : [],
    );
    if (answers.length === 0) return { status: "failed" } as const;
    const notes = answers.flatMap(({ environmentId, notes }) =>
      notes.map((note) => ({ ...note, environmentId, note, waitingOnOpenNote: false })),
    );
    return {
      status: "ready",
      notes: pickFive(notes, today).map(({ environmentId, note }) => ({ environmentId, note })),
    } as const;
  }).pipe(Atom.withLabel("notes:five")),
);

export function useFiveNotes(environmentIds: ReadonlyArray<EnvironmentId>, today: string) {
  const registry = useContext(RegistryContext);
  const five = useAtomValue(fiveAtom(JSON.stringify({ today, environmentIds })));
  return five.status === "failed"
    ? {
        ...five,
        retry: () => {
          for (const environmentId of environmentIds) {
            registry.refresh(noteEnvironment.five({ environmentId, input: { today } }));
          }
        },
      }
    : five;
}

interface NoteDraft {
  readonly text: string;
  readonly error: string | null;
}

/** Outlives the page: a save that fails after he left must not lose his words. */
export const noteDraftAtom = Atom.make<NoteDraft>({ text: "", error: null }).pipe(
  Atom.keepAlive,
  Atom.withLabel("notes:draft"),
);

/** Where a new note is saved, or null while no connected environment takes notes. */
export function useAddNote(
  environments: NotesEnvironments,
  options: {
    readonly onAdded: (environmentId: EnvironmentId, note: Note) => void;
    readonly onUnknown: () => void;
  },
) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const add = useAtomCommand(noteEnvironment.add, { reportFailure: false });
  const resolution = resolveNoteCaptureTarget({
    current: null,
    environments: environments.connected.map((environmentId) => ({
      environmentId,
      supportsIssues: true,
    })),
    projects: useProjects().map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
  });
  // Unlike the capture dialog, a line needs no project, so one is not required to save it.
  const environmentId =
    resolution.status === "ready"
      ? resolution.target.environmentId
      : (environments.connected[0] ?? null);

  const save = async (said: string) => {
    if (environmentId === null || said.trim() === "") return;
    registry.set(noteDraftAtom, { text: "", error: null });
    const controller = new AbortController();
    const settled = await settleWithin(
      () => add({ environmentId, input: { said, flag: false } }, { signal: controller.signal }),
      NOTE_ACTION_DEADLINE_MS,
    );
    if (settled.status === "ok" && settled.value._tag === "Success") {
      refreshIssueLists(environmentId);
      options.onAdded(environmentId, settled.value.value);
      return;
    }
    let error: string;
    if (
      settled.status === "ok" &&
      settled.value._tag === "Failure" &&
      lacksNotes(settled.value.cause)
    ) {
      error = gt`Update this environment's RuCode server to use notes.`;
    } else if (settled.status === "ok" && settled.value._tag === "Failure") {
      const unknown = isAtomCommandOutcomeUnknown(settled.value);
      error = unknown
        ? gt`The server did not answer. The note may already be saved.`
        : readableFailure(
            squashAtomCommandFailure(settled.value),
            gt`The note could not be saved.`,
          );
      if (unknown) options.onUnknown();
    } else {
      controller.abort();
      error = gt`The server did not answer. The note may already be saved.`;
      options.onUnknown();
    }
    registry.update(noteDraftAtom, ({ text }) => ({
      text: text.trim() === "" ? said : `${said} ${text}`,
      error,
    }));
  };
  return { environmentId, save };
}

/** `toServerClock` can run ahead of the host by one network delay, which would hide a real change. */
const SERVER_CLOCK_MARGIN_MS = 5_000;

const changeStart = (environmentId: EnvironmentId) =>
  toServerClock(environmentId, Date.now()) - SERVER_CLOCK_MARGIN_MS;

/** Setting the current status returns the unchanged note, including its old history. */
const statusChanged = (note: Note, status: NoteSetStatusInput["status"], startedAt: number) => {
  const last = note.history.at(-1);
  return (
    last?.event === (status === "open" ? "reopened" : status) && Date.parse(last.at) >= startedAt
  );
};

const wasWorkedOn = (changed: Note) => {
  const before = changed.history.at(-2)?.event;
  return before === "picked-up" || before === "broke-again";
};

/** Null for a note that holds a fix link: closing by hand never supplies one, so another close owns it. */
const undoOfClose = (closed: Note): NoteSetStatusInput | null =>
  closed.built
    ? null
    : wasWorkedOn(closed) && closed.picked
      ? { key: closed.key, status: "picked-up", threadId: closed.picked.threadId }
      : { key: closed.key, status: "open" };

/** What can be done to a note, from its ticket and from Five at a time. */
export function useNoteActions() {
  const gt = useGT();
  const options = { reportFailure: false };
  const edit = useAtomCommand(noteEnvironment.edit, options);
  const start = useAtomCommand(noteEnvironment.start, options);
  const stop = useAtomCommand(noteEnvironment.stop, options);
  const setStatus = useAtomCommand(noteEnvironment.setStatus, options);
  const later = useAtomCommand(noteEnvironment.later, options);
  const setComesBack = useAtomCommand(noteEnvironment.setComesBack, options);
  const answer = useAtomCommand(noteEnvironment.answer, options);

  // The composer lists the same notes as issues.
  const thenIssues = async <A, E>(
    environmentId: EnvironmentId,
    result: Promise<AtomCommandResult<A, E>>,
  ) => {
    const settled = await result;
    if (settled._tag === "Success") refreshIssueLists(environmentId);
    return settled;
  };

  const reopen = ({ environmentId, key }: NoteRef, signal?: AbortSignal) =>
    thenIssues(
      environmentId,
      setStatus({ environmentId, input: { key, status: "open" } }, signal && { signal }),
    );

  const undoClose = async (
    environmentId: EnvironmentId,
    input: NoteSetStatusInput,
  ): Promise<void> => {
    const settled = await settleWithin(
      () => thenIssues(environmentId, setStatus({ environmentId, input })),
      NOTE_ACTION_DEADLINE_MS,
    );
    if (settled.status === "ok" && settled.value._tag === "Success") return;
    const failure =
      settled.status === "ok" && settled.value._tag === "Failure"
        ? squashAtomCommandFailure(settled.value)
        : null;
    toastManager.add({
      type: "error",
      title: gt`The state could not be changed`,
      description: readableFailure(failure, gt`The server did not answer.`),
      actionProps: { children: gt`Retry`, onClick: () => void undoClose(environmentId, input) },
    });
  };

  return {
    edit: (environmentId: EnvironmentId, input: NoteEditInput, signal: AbortSignal) =>
      thenIssues(environmentId, edit({ environmentId, input }, { signal })),
    start: ({ environmentId, key }: NoteRef, signal: AbortSignal, projectId?: ProjectId) =>
      thenIssues(
        environmentId,
        start(
          { environmentId, input: { key, ...(projectId === undefined ? {} : { projectId }) } },
          { signal },
        ),
      ),
    stop: ({ environmentId, key }: NoteRef, signal: AbortSignal) =>
      thenIssues(environmentId, stop({ environmentId, input: { key } }, { signal })),
    reopen,
    close: async ({ environmentId, key }: NoteRef, signal: AbortSignal) => {
      const startedAt = changeStart(environmentId);
      const result = await thenIssues(
        environmentId,
        setStatus({ environmentId, input: { key, status: "closed" } }, { signal }),
      );
      if (result._tag === "Success") {
        const undo = statusChanged(result.value, "closed", startedAt)
          ? undoOfClose(result.value)
          : null;
        const toastId = toastManager.add({
          type: "success",
          title: gt({ context: "note status" })`Closed`,
          timeout: UNDO_MS,
          ...(undo && {
            data: { actionVariant: "outline" as const },
            actionProps: {
              children: gt`Undo`,
              onClick: () => {
                toastManager.close(toastId);
                void undoClose(environmentId, undo);
              },
            },
          }),
        });
      }
      return result;
    },
    later: ({ environmentId, key }: NoteRef, today: string, signal: AbortSignal) =>
      later({ environmentId, input: { key, today } }, { signal }),
    setComesBack: ({ environmentId, key }: NoteRef, value: NoteReminder, signal: AbortSignal) =>
      setComesBack({ environmentId, input: { key, ...value } }, { signal }),
    answer: (
      { environmentId, key }: NoteRef,
      value: Pick<NoteAnswerInput, "question" | "answer">,
      signal: AbortSignal,
    ) => answer({ environmentId, input: { key, ...value } }, { signal }),
  };
}

export type BulkAction = "close" | "reopen" | "someday" | "open";
type Change = {
  environmentId: EnvironmentId;
  input: NoteSetStatusInput | NoteComesBackInput;
};

const bulkPermissions = Atom.family((ids: string) =>
  Atom.make((get) => {
    const environments = JSON.parse(ids) as EnvironmentId[];
    return {
      status: environments.every((id) => get(noteEnvironment.setStatus.permissionAtom(id))),
      move: environments.every((id) => get(noteEnvironment.setComesBack.permissionAtom(id))),
    };
  }),
);

export function useBulkNotes(notes: ReadonlyArray<ListedNote>) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { batch } = noteEnvironment;
  const permissions = useAtomValue(
    bulkPermissions(JSON.stringify([...new Set(notes.map((note) => note.environmentId))])),
  );
  const setStatus = useAtomCommand(batch.setStatus, { reportFailure: false });
  const setComesBack = useAtomCommand(batch.setComesBack, { reportFailure: false });

  const applyOne = async ({ environmentId, input }: Change) => {
    const startedAt = changeStart(environmentId);
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const settled = await settleWithin(
      () =>
        "status" in input
          ? setStatus({ environmentId, input }, options)
          : setComesBack({ environmentId, input }, options),
      NOTE_ACTION_DEADLINE_MS,
    );
    if (settled.status === "timed-out") {
      controller.abort();
      return "unknown" as const;
    }
    if (settled.status === "failed") return null;
    if (isAtomCommandOutcomeUnknown(settled.value)) return "unknown" as const;
    if (settled.value._tag === "Failure") return null;
    const note = settled.value.value;
    return "status" in input && !statusChanged(note, input.status, startedAt)
      ? ("unchanged" as const)
      : note;
  };

  const apply = async (changes: ReadonlyArray<Change>) => {
    // Each machine serializes writes. Time only the request, not its wait behind the batch.
    const queues = new Map<EnvironmentId, Promise<unknown>>();
    const results = await Promise.all(
      changes.map((change) => {
        const last = queues.get(change.environmentId) ?? Promise.resolve();
        const next = last.then(() => applyOne(change));
        queues.set(change.environmentId, next);
        return next;
      }),
    );
    for (const id of queues.keys()) {
      batch.refresh(registry, id);
      refreshIssueLists(id);
    }
    return results;
  };

  const unconfirmed = gt`The changes may have gone through. Check the notes before trying again.`;
  const failure = (count: number) =>
    gt`${plural({ count }, { one: part`Could not change ${{ count }} note.`, other: part`Could not change ${{ count }} notes.` })}`;
  const undo = async (changes: ReadonlyArray<Change>) => {
    const results = await apply(changes);
    const failed = changes.filter((_, index) => results[index] === null);
    const unknown = results.includes("unknown");
    if (failed.length === 0) {
      if (unknown) toastManager.add({ type: "warning", title: unconfirmed });
    } else {
      const id = toastManager.add({
        type: "error",
        title: failure(failed.length),
        ...(unknown ? { description: unconfirmed } : {}),
        actionProps: {
          children: gt`Retry`,
          onClick: () => {
            toastManager.close(id);
            void undo(failed);
          },
        },
      });
    }
  };

  const run = async (action: BulkAction) => {
    const targets = notes.filter(({ row }) => action !== "someday" || row.status !== "picked-up");
    const skipped = notes.length - targets.length;
    const results = await apply(
      targets.map(({ environmentId, row }) => ({
        environmentId,
        input:
          action === "close" || action === "reopen"
            ? { key: row.key, status: action === "close" ? "closed" : "open" }
            : { key: row.key, comesBack: row.comesBack, someday: action === "someday" },
      })),
    );
    const restore: Change[] = [];
    const failed: string[] = [];
    let count = 0;
    targets.forEach(({ environmentId, row }, index) => {
      const result = results[index];
      const { key } = row;
      if (!result || result === "unknown") {
        failed.push(noteId({ environmentId, key }));
        return;
      }
      if (result === "unchanged") return;
      count += 1;
      let input: Change["input"] | null;
      if (action === "someday" || action === "open") {
        input = { key, comesBack: row.comesBack, someday: row.someday };
      } else if (action === "reopen") {
        // Work had started again since the list was read, so the listed fix did not hold.
        input = wasWorkedOn(result)
          ? null
          : { key, status: "closed", ...(row.built ? { built: row.built } : {}) };
      } else {
        input = undoOfClose(result);
      }
      if (input) restore.push({ environmentId, input });
    });
    const success =
      action === "close"
        ? gt`${plural({ count }, { one: part`Closed ${{ count }} note`, other: part`Closed ${{ count }} notes` })}`
        : action === "reopen"
          ? gt`${plural({ count }, { one: part`Reopened ${{ count }} note`, other: part`Reopened ${{ count }} notes` })}`
          : action === "open"
            ? gt`Moved to Open`
            : gt`Moved to Someday`;
    const rejected = results.filter((result) => result === null).length;
    const unknown = results.includes("unknown");
    const issues = [
      rejected > 0 ? failure(rejected) : null,
      unknown ? unconfirmed : null,
      skipped > 0
        ? gt`${plural({ count: skipped }, { one: part`${{ count: skipped }} picked-up note stayed open.`, other: part`${{ count: skipped }} picked-up notes stayed open.` })}`
        : null,
    ]
      .filter((value) => value !== null)
      .join(" ");
    const toastId = toastManager.add({
      type: rejected > 0 ? "error" : skipped > 0 || unknown ? "warning" : "success",
      title: count > 0 ? success : issues || gt`The notes had already changed.`,
      ...(count > 0
        ? {
            description: issues,
            timeout: UNDO_MS,
          }
        : {}),
      ...(restore.length > 0
        ? {
            data: { actionVariant: "outline" as const },
            actionProps: {
              children: gt`Undo`,
              onClick: () => {
                toastManager.close(toastId);
                void undo(restore);
              },
            },
          }
        : {}),
    });
    return failed;
  };
  return { permissions, run };
}
