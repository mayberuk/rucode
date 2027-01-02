import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandOutcomeUnknown,
  isAwaitingAnswer,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  NoteError,
  type Note,
  type NoteAnswerInput,
  type NoteAuthorFilter,
  type NoteEditInput,
  type NoteUndoInput,
  type NoteRow,
  type NotesListResult,
} from "@t3tools/contracts/note";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  compareNotesIgnoringAuthor,
  isByAuthor,
  pickFive,
  type NoteTab,
} from "@t3tools/shared/noteList";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { part, plural, useGT, useMessages } from "gt-react";
import { useContext, useState } from "react";

import {
  noteAttachmentInput,
  noteSaveBlock,
  resolveNoteCaptureTarget,
  summarizeNoteUploads,
} from "~/components/issue/noteCapture.logic";
import { NOTE_ACTION_DEADLINE_MS, settleWithin } from "~/components/issue/noteSelection.logic";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { toastManager } from "~/components/ui/toast";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { refreshIssueLists } from "~/state/issues";
import { NOTE_JOIN_LIMIT, noteEnvironment } from "~/state/notes";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { releaseStagedNoteFile, type StagedNoteFile } from "./noteFiles";
import type { NoteReminder } from "./NoteReminderMenu";

const UNDO_MS = 6_000;

export interface NoteRef {
  readonly environmentId: EnvironmentId;
  readonly key: string;
}

export interface ListedNote {
  readonly environmentId: EnvironmentId;
  readonly row: NoteRow;
  readonly snippet?: string | null;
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
  /** Undefined from a server too old to filter, whose pages then come the old way. */
  readonly repositories: NotesListResult["repositories"];
  readonly order?: NotesListResult["order"];
  readonly pickedUp: ReadonlyArray<{ readonly key: string; readonly title: string }>;
  /** When the oldest of its pages was read; 0 before the first answer. */
  readonly readAt: number;
  readonly pages: number;
  readonly hasMore: boolean;
  readonly failure: Cause.Cause<unknown> | null;
  readonly isReading: boolean;
  readonly isAwaiting: boolean;
}

export interface NoteFilter {
  readonly by: NoteAuthorFilter;
  readonly repository: string | undefined;
}

interface NotesTarget {
  readonly tab: NoteTab;
  readonly today: string;
  readonly by: NoteAuthorFilter;
  readonly repository?: string | undefined;
  readonly metadataOnly?: true | undefined;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly pages: number | null;
  }>;
}

const pageAtom = (
  environmentId: EnvironmentId,
  { tab, today, by, repository, metadataOnly }: Omit<NotesTarget, "environments">,
  cursor: string | null,
) =>
  noteEnvironment.list({
    environmentId,
    input: {
      tab,
      today,
      by,
      order: "date",
      ...(metadataOnly ? { metadataOnly } : {}),
      ...(repository === undefined ? {} : { repository }),
      ...(cursor === null ? {} : { cursor }),
    },
  });

const listingAtom = Atom.family((target: string) =>
  Atom.make((get): ReadonlyArray<EnvironmentNotes> => {
    const { environments, ...input } = JSON.parse(target) as NotesTarget;
    const before = Option.getOrUndefined(get.self<ReadonlyArray<EnvironmentNotes>>());
    return environments.map(({ environmentId, pages: wanted }): EnvironmentNotes => {
      const rows = new Map<string, NoteRow>();
      let pickedUp: EnvironmentNotes["pickedUp"] = [];
      let counts: NotesListResult["counts"];
      let repositories: NotesListResult["repositories"];
      let order: NotesListResult["order"];
      let readAt = 0;
      let pages = 0;
      let failure: EnvironmentNotes["failure"] = null;
      let isReading = false;
      let isAwaiting = false;
      let cursor: string | null = null;
      while ((wanted === null || pages < wanted) && (pages === 0 || cursor !== null)) {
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
          repositories = success.value.repositories;
          order = success.value.order;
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
        repositories,
        order,
        pickedUp,
        readAt,
        pages,
        hasMore: cursor !== null,
        ...state,
      };
    });
  }).pipe(Atom.withLabel("notes:listing")),
);

const tabCountsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const counts: Partial<Record<NoteTab, NotesListResult["counts"]>> = {};
    for (const { environmentId, ...input } of JSON.parse(key) as ReadonlyArray<
      Omit<NotesTarget, "environments"> & { environmentId: EnvironmentId }
    >) {
      const value = AsyncResult.getOrElse(
        get(pageAtom(environmentId, { ...input, metadataOnly: true }, null)),
        () => null,
      );
      const next = value?.counts;
      if (
        next === undefined ||
        (input.repository !== undefined && value?.repositories === undefined)
      ) {
        counts[input.tab] = undefined;
      } else if (!(input.tab in counts)) {
        counts[input.tab] = next;
      } else {
        const total = counts[input.tab];
        if (total !== undefined) {
          counts[input.tab] = {
            yours: total.yours + next.yours,
            agents: total.agents + next.agents,
          };
        }
      }
    }
    return counts;
  }).pipe(Atom.withLabel("notes:tab-counts")),
);

function refreshListing(registry: AtomRegistry.AtomRegistry, target: string) {
  const { environments, ...input } = JSON.parse(target) as NotesTarget;
  for (const { environmentId, pages } of environments) {
    let cursor: string | null = null;
    for (let page = 0; pages === null || page < pages; page += 1) {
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
  environments: ReadonlyArray<
    Pick<EnvironmentNotes, "environmentId" | "rows" | "hasMore" | "repositories" | "order">
  >,
  tab: NoteTab,
  today: string,
  order?: "date",
): ReadonlyArray<ListedNote> {
  const compare = compareNotesIgnoringAuthor(tab, today, order);
  const ends = environments.flatMap(({ rows, hasMore, repositories, order: received }) => {
    // A server using another order cannot tell us which rows belong before the next page.
    const last =
      hasMore && repositories !== undefined && received === order
        ? rows.toSorted(compare).at(-1)
        : undefined;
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

export const listedNoteRow = (note: Note): NoteRow => ({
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
  picked: note.picked,
  brokeAgain: note.brokeAgain !== null,
  heldTwice: note.repeatOf?.state === "held-twice",
  created: note.created,
  closedAt: note.closedAt,
});

/** The notes of one tab, from every environment that answers. */
export function useNotes(
  tab: NoteTab,
  today: string,
  { by, repository }: NoteFilter,
  grouped = false,
) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const environments = useNotesEnvironments();
  const listKey = JSON.stringify([tab, today, by, repository]);
  const [requested, setRequested] = useState({
    listKey,
    pages: new Map<EnvironmentId, number>(),
  });
  const [added, setAdded] = useState<ReadonlyArray<AddedNote>>([]);
  const pages = requested.listKey === listKey ? requested.pages : new Map<EnvironmentId, number>();
  const target = JSON.stringify({
    tab,
    today,
    by,
    repository,
    environments: environments.capable.map((environmentId) => ({
      environmentId,
      pages: grouped ? null : (pages.get(environmentId) ?? 1),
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
  const inactive = (["open", "someday", "closed"] as const).filter((name) => name !== tab);
  const countTargets = inactive.flatMap((name) =>
    listing.flatMap(({ environmentId, order }) =>
      order === "date"
        ? [
            {
              tab: name,
              environmentId,
              today,
              by: name === "open" ? ("yours" as const) : ("all" as const),
              repository,
            },
          ]
        : [],
    ),
  );
  const inactiveCounts = useAtomValue(tabCountsAtom(JSON.stringify(countTargets)));
  const refresh = () => {
    refreshListing(registry, target);
    for (const { environmentId, ...input } of countTargets) {
      registry.refresh(pageAtom(environmentId, { ...input, metadataOnly: true }, null));
    }
  };
  useLiveRefresh(() => (isReading ? false : refresh()), { key: "notes" });

  const shown = (row: NoteRow) =>
    isByAuthor(row, by) && (repository === undefined || row.repository === repository);
  const entries = listing.map((entry) => {
    const unread =
      tab === "open"
        ? added.flatMap(({ environmentId, row, at }) =>
            environmentId === entry.environmentId &&
            at > entry.readAt &&
            !entry.rows.some(({ key }) => key === row.key)
              ? [row]
              : [],
          )
        : [];
    return {
      ...entry,
      // The next page of one that is not connected cannot load, so nothing may wait for it.
      hasMore: entry.hasMore && environments.connected.includes(entry.environmentId),
      unread: unread.filter(shown),
      // An older server sends every row, whatever was asked.
      rows: [...unread, ...entry.rows].filter(shown),
    };
  });

  // A machine that never answered and cannot now must not hold the counts and filter back.
  const reachable = entries.filter(
    (entry) =>
      entry.pages > 0 ||
      (entry.failure === null && environments.connected.includes(entry.environmentId)),
  );
  const counted = reachable.reduce<NotesListResult["counts"]>(
    (total, entry) => {
      // An older server counts every repository.
      const filtered = repository === undefined || entry.repositories !== undefined;
      if (!total || !entry.counts || !filtered) return undefined;
      return {
        yours: total.yours + entry.counts.yours + entry.unread.length,
        agents: total.agents + entry.counts.agents,
      };
    },
    { yours: 0, agents: 0 },
  );
  // Another author is another read; the counts stay the same, so they stay on screen.
  const countsKey = JSON.stringify([tab, repository]);
  const [lastCounts, setLastCounts] = useState({ key: countsKey, counts: counted });
  const answered = reachable.length > 0 && reachable.every((entry) => entry.pages > 0);
  if (
    answered &&
    (lastCounts.key !== countsKey ||
      lastCounts.counts?.yours !== counted?.yours ||
      lastCounts.counts?.agents !== counted?.agents)
  ) {
    setLastCounts({ key: countsKey, counts: counted });
  }

  const repositories = [
    ...new Set(
      listing.flatMap(
        (entry) =>
          entry.repositories ??
          entry.rows.flatMap((row) => (row.repository === null ? [] : [row.repository])),
      ),
    ),
  ];
  const [lastRepositories, setLastRepositories] = useState(repositories);
  if (answered && JSON.stringify(repositories) !== JSON.stringify(lastRepositories)) {
    setLastRepositories(repositories);
  }

  return {
    environments,
    listKey,
    rows: mergeNotes(entries, tab, today, "date"),
    loaded: listing.reduce((total, entry) => total + entry.pages, 0),
    repositories: answered ? repositories : lastRepositories,
    offline: offline.map((env) => env.label),
    failedMachine: environments.all.find((env) => env.environmentId === failed?.environmentId)
      ?.label,
    counts: {
      ...inactiveCounts,
      [tab]: answered ? counted : lastCounts.key === countsKey ? lastCounts.counts : undefined,
    } as Partial<Record<NoteTab, NotesListResult["counts"]>>,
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
      setAdded((current) => [
        ...current.filter((entry) => {
          const listed = listing.find(({ environmentId }) => environmentId === entry.environmentId);
          return listed === undefined || entry.at > listed.readAt;
        }),
        { environmentId, row: listedNoteRow(note), at: Date.now() },
      ]),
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
  readonly files: ReadonlyArray<StagedNoteFile>;
  /** Where `files` were uploaded, so where the note has to be saved while it has any. */
  readonly environmentId: EnvironmentId | null;
}

export const EMPTY_NOTE_DRAFT: NoteDraft = {
  text: "",
  error: null,
  files: [],
  environmentId: null,
};

/** Outlives the page: a save that fails after it is left must not lose the words or files. */
export const noteDraftAtom = Atom.make<NoteDraft>(EMPTY_NOTE_DRAFT).pipe(
  Atom.keepAlive,
  Atom.withLabel("notes:draft"),
);

const noteDraftFilesEnvironmentAtom = Atom.make((get) => {
  const draft = get(noteDraftAtom);
  return draft.files.length === 0 ? null : draft.environmentId;
});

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
  const filesEnvironmentId = useAtomValue(noteDraftFilesEnvironmentAtom);
  // Unlike the capture dialog, a line needs no project, so one is not required to save it.
  const openEnvironmentId =
    resolution.status === "ready"
      ? resolution.target.environmentId
      : (environments.connected[0] ?? null);
  const environmentId = filesEnvironmentId ?? openEnvironmentId;

  const save = async (said: string) => {
    if (environmentId === null) return;
    const { files } = registry.get(noteDraftAtom);
    const uploads = summarizeNoteUploads(
      files,
      useAttachmentUploadStore.getState().uploadsByImageId,
      environmentId,
    );
    if (noteSaveBlock({ said, fileCount: files.length, saving: false, uploads }) !== null) return;
    registry.set(noteDraftAtom, EMPTY_NOTE_DRAFT);
    const controller = new AbortController();
    const settled = await settleWithin(
      () =>
        add(
          { environmentId, input: { said, flag: false, ...noteAttachmentInput(uploads) } },
          { signal: controller.signal },
        ),
      NOTE_ACTION_DEADLINE_MS,
    );
    if (settled.status === "ok" && settled.value._tag === "Success") {
      refreshIssueLists(environmentId);
      options.onAdded(environmentId, settled.value.value);
      for (const file of files) releaseStagedNoteFile(file);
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
    registry.update(noteDraftAtom, (since) => ({
      text:
        said.trim() === "" ? since.text : since.text.trim() === "" ? said : `${said} ${since.text}`,
      error,
      files: [...files, ...since.files],
      environmentId,
    }));
  };
  return { environmentId, save };
}

type Sent<A> = { readonly note: A } | "unknown" | "refused" | "failed";

/** Each machine takes its changes one after the other and refreshes its lists once. */
function useBatch() {
  const registry = useContext(RegistryContext);
  return async <C extends { readonly environmentId: EnvironmentId }, A, E>(
    changes: ReadonlyArray<C>,
    send: (change: C, options: { signal: AbortSignal }) => Promise<AtomCommandResult<A, E>>,
  ) => {
    const sendOne = async (change: C): Promise<Sent<A>> => {
      const controller = new AbortController();
      const settled = await settleWithin(
        () => send(change, { signal: controller.signal }),
        NOTE_ACTION_DEADLINE_MS,
      );
      if (settled.status === "timed-out") {
        controller.abort();
        return "unknown";
      }
      if (settled.status === "failed") return "failed";
      if (isAtomCommandOutcomeUnknown(settled.value)) return "unknown";
      if (settled.value._tag === "Success") return { note: settled.value.value };
      return noteErrorReason(squashAtomCommandFailure(settled.value)) === "invalid"
        ? "refused"
        : "failed";
    };
    const queues = new Map<EnvironmentId, Promise<unknown>>();
    const results = await Promise.all(
      changes.map((change) => {
        const last = queues.get(change.environmentId) ?? Promise.resolve();
        const next = last.then(() => sendOne(change));
        queues.set(change.environmentId, next);
        return next;
      }),
    );
    for (const id of queues.keys()) {
      noteEnvironment.batch.refresh(registry, id);
      refreshIssueLists(id);
    }
    return results;
  };
}

function useBatchMessages() {
  const gt = useGT();
  return {
    unconfirmed: gt`The changes may have gone through. Check the notes before trying again.`,
    failure: (count: number) =>
      gt`${plural({ count }, { one: part`Could not change ${{ count }} note.`, other: part`Could not change ${{ count }} notes.` })}`,
  };
}

type Undo = { readonly environmentId: EnvironmentId; readonly input: NoteUndoInput };

/** The Undo button for a toast, which only the server can fill: this page may show an old note. */
function useUndoAction() {
  const gt = useGT();
  const send = useBatch();
  const { unconfirmed, failure } = useBatchMessages();
  const undoNote = useAtomCommand(noteEnvironment.batch.undo, { reportFailure: false });

  const undo = async (changes: ReadonlyArray<Undo>) => {
    const results = await send(changes, undoNote);
    const failed = changes.filter((_, index) => results[index] === "failed");
    const refused = results.filter((result) => result === "refused").length;
    const notes = [
      refused > 0
        ? gt`${plural({ count: refused }, { one: part`Undo no longer works for ${{ count: refused }} note, so it was left as it is.`, other: part`Undo no longer works for ${{ count: refused }} notes, so they were left as they are.` })}`
        : null,
      results.includes("unknown") ? unconfirmed : null,
    ].filter((value) => value !== null);
    if (failed.length === 0) {
      if (notes.length > 0) toastManager.add({ type: "warning", title: notes.join(" ") });
      return;
    }
    const id = toastManager.add({
      type: "error",
      title: failure(failed.length),
      ...(notes.length > 0 ? { description: notes.join(" ") } : {}),
      actionProps: {
        children: gt`Retry`,
        onClick: () => {
          toastManager.close(id);
          void undo(failed);
        },
      },
    });
  };

  return (changes: ReadonlyArray<Undo>, closeToast: () => void) =>
    changes.length === 0
      ? {}
      : {
          data: { actionVariant: "outline" as const },
          actionProps: {
            children: gt`Undo`,
            onClick: () => {
              closeToast();
              void undo(changes);
            },
          },
        };
}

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
  const undoAction = useUndoAction();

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
      const result = await thenIssues(
        environmentId,
        setStatus({ environmentId, input: { key, status: "closed" } }, { signal }),
      );
      if (result._tag === "Success") {
        const { undo } = result.value;
        const toastId = toastManager.add({
          type: "success",
          title: gt({ context: "note status" })`Closed`,
          timeout: UNDO_MS,
          ...undoAction(undo ? [{ environmentId, input: { key, undo } }] : [], () =>
            toastManager.close(toastId),
          ),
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
  const { batch } = noteEnvironment;
  const send = useBatch();
  const { unconfirmed, failure } = useBatchMessages();
  const undoAction = useUndoAction();
  const permissions = useAtomValue(
    bulkPermissions(JSON.stringify([...new Set(notes.map((note) => note.environmentId))])),
  );
  const setStatus = useAtomCommand(batch.setStatus, { reportFailure: false });
  const setComesBack = useAtomCommand(batch.setComesBack, { reportFailure: false });

  const run = async (action: BulkAction) => {
    const targets = notes.filter(({ row }) => action !== "someday" || row.status !== "picked-up");
    const skipped = notes.length - targets.length;
    const results = await send(targets, ({ environmentId, row: { key, comesBack } }, options) =>
      action === "close" || action === "reopen"
        ? setStatus(
            { environmentId, input: { key, status: action === "close" ? "closed" : "open" } },
            options,
          )
        : setComesBack(
            { environmentId, input: { key, comesBack, someday: action === "someday" } },
            options,
          ),
    );
    const restore: Undo[] = [];
    const failed: string[] = [];
    let count = 0;
    targets.forEach(({ environmentId, row }, index) => {
      const result = results[index]!;
      if (typeof result === "string") {
        failed.push(noteId({ environmentId, key: row.key }));
        return;
      }
      const { undo } = result.note;
      if (undo === null) return;
      count += 1;
      if (undo) restore.push({ environmentId, input: { key: row.key, undo } });
    });
    const success =
      action === "close"
        ? gt`${plural({ count }, { one: part`Closed ${{ count }} note`, other: part`Closed ${{ count }} notes` })}`
        : action === "reopen"
          ? gt`${plural({ count }, { one: part`Reopened ${{ count }} note`, other: part`Reopened ${{ count }} notes` })}`
          : action === "open"
            ? gt`Moved to Open`
            : gt`Moved to Someday`;
    const unknown = results.includes("unknown");
    const rejected = failed.length - results.filter((result) => result === "unknown").length;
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
      ...undoAction(restore, () => toastManager.close(toastId)),
    });
    return failed;
  };
  return { permissions, run };
}
