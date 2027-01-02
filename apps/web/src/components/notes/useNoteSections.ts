import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { noteWorkState } from "@t3tools/client-runtime/state/notes";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { noteEnvironment } from "~/state/notes";
import { environmentThreadShells } from "~/state/threads";

import {
  firstRecentNoteDay,
  NOTE_LISTS,
  noteDate,
  noteDateWithYear,
  noteDayKey,
  noteListName,
  type NoteListName,
} from "./noteGrouping.logic";
import { noteId, type ListedNote } from "./useNotes";

export interface NoteWork {
  readonly threadId: ThreadId;
  readonly title: string | null;
  readonly state: "ready" | "working" | "picked-up";
}

interface PickedRow {
  readonly environmentId: EnvironmentId;
  readonly key: string;
  readonly threadId?: ThreadId | null;
}

const noteWorkAtom = Atom.family((targets: string) =>
  Atom.make((get) => {
    const work = new Map<string, NoteWork>();
    for (const { environmentId, key, threadId } of JSON.parse(
      targets,
    ) as ReadonlyArray<PickedRow>) {
      const id =
        threadId === undefined
          ? Option.getOrUndefined(
              AsyncResult.value(get(noteEnvironment.get({ environmentId, input: { key } }))),
            )?.picked?.threadId
          : threadId;
      if (!id) continue;
      const chat = get(
        environmentThreadShells.quietThreadShellAtom(scopeThreadRef(environmentId, id)),
      );

      work.set(noteId({ environmentId, key }), {
        threadId: id,
        title: chat?.title ?? null,
        state: noteWorkState(chat),
      });
    }
    return work;
  }).pipe(Atom.withLabel("notes:linked-work")),
);

export interface NoteGroup {
  readonly key: string | null;
  readonly label: string;
  readonly notes: ReadonlyArray<ListedNote>;
}

export interface NoteSection {
  readonly key: string;
  readonly label: string;
  readonly count?: number;
  readonly notes: ReadonlyArray<ListedNote>;
  readonly folders?: ReadonlyArray<NoteGroup>;
  readonly showRepository?: boolean;
}

export function useNoteListLabels(): Record<NoteListName, string> {
  const gt = useGT();
  return {
    yours: gt({ context: "notes written by the person" })`Yours`,
    agents: gt`From agents`,
    someday: gt({ context: "note status" })`Someday`,
    closed: gt({ context: "note status" })`Closed`,
  };
}

export function useNoteSections({
  notes,
  labelsOfRepositories,
  search,
  byRepository,
  list,
  now,
}: {
  notes: ReadonlyArray<ListedNote>;
  labelsOfRepositories: ReadonlyMap<string, string>;
  search: boolean;
  byRepository: boolean;
  list: NoteListName | "all";
  now: Date;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const labels = useNoteListLabels();
  const work = useAtomValue(
    noteWorkAtom(
      JSON.stringify(
        notes.flatMap(({ environmentId, row }): ReadonlyArray<PickedRow> =>
          row.status !== "picked-up"
            ? []
            : [
                {
                  environmentId,
                  key: row.key,
                  ...(row.picked === undefined ? {} : { threadId: row.picked?.threadId ?? null }),
                },
              ],
        ),
      ),
    ),
  );
  const firstDay = firstRecentNoteDay(now);

  if (search) {
    const sections = NOTE_LISTS.flatMap((name): ReadonlyArray<NoteSection> => {
      const matches = notes.filter(({ row }) => noteListName(row) === name);
      return matches.length > 0
        ? [{ key: name, label: labels[name], count: matches.length, notes: matches }]
        : [];
    });
    return { sections, work, firstDay };
  }

  const sections: NoteSection[] = [];
  const remainder: ListedNote[] = [];
  const ready: ListedNote[] = [];
  const working: ListedNote[] = [];
  const picked: ListedNote[] = [];
  for (const note of notes) {
    if (note.row.status !== "picked-up") {
      remainder.push(note);
      continue;
    }
    const state = work.get(noteId({ environmentId: note.environmentId, key: note.row.key }))?.state;
    (state === "ready" ? ready : state === "working" ? working : picked).push(note);
  }
  const report = list === "agents";
  const addWork = (key: string, label: string, notes: ReadonlyArray<ListedNote>) => {
    if (notes.length > 0) {
      sections.push({
        key,
        label,
        notes,
        showRepository: false,
        ...(report ? { count: notes.length } : {}),
      });
    }
  };
  addWork("ready", gt`Ready to check`, ready);
  addWork("working", gt`Being worked on`, working);
  addWork("picked", gt`Picked up`, picked);

  if (report || byRepository) {
    const folders = [...Map.groupBy(remainder, ({ row }) => row.repository)].map(
      ([key, notes]) => ({
        key,
        notes,
        label: key === null ? gt`No repository` : (labelsOfRepositories.get(key) ?? key),
      }),
    );
    folders.sort((a, b) =>
      a.key === null || b.key === null
        ? (Number(a.key === null) - Number(b.key === null)) * (report ? 1 : -1)
        : a.label.localeCompare(b.label, locale),
    );
    if (report && folders.length > 0) {
      sections.push({
        key: "pending",
        label: gt`Not started`,
        count: remainder.length,
        notes: [],
        folders,
      });
    } else {
      for (const { key, label, notes } of folders) {
        sections.push({
          key: `repository:${key ?? ""}`,
          label,
          count: notes.length,
          notes,
          showRepository: false,
        });
      }
    }
  } else {
    const grouped = Map.groupBy(remainder, ({ row }) => {
      const day = noteDayKey(noteDate(row));
      return day >= firstDay ? "recent" : day.slice(0, 7);
    });
    for (const [key, rows] of grouped) {
      const month = new Date(`${key}-15T12:00:00Z`);
      const label =
        key === "recent"
          ? gt`Last 7 days`
          : month.toLocaleDateString(locale, {
              calendar: "gregory",
              month: "long",
              ...(noteDateWithYear(month, now) ? { year: "numeric" } : {}),
            });
      sections.push({ key, label, notes: rows });
    }
  }
  return { sections, work, firstDay };
}
