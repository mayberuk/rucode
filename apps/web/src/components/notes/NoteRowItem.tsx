import { useGT } from "gt-react";
import { Fragment, useEffect, useRef } from "react";

import { encodeNoteDragPayload } from "~/components/chat/composerMentionDrag";
import { NOTES_TRACKER } from "~/components/issue/noteCapture.logic";
import { noteChipRefFromEntry } from "~/components/issue/noteSelection.logic";
import { NoteTitleText } from "~/components/issue/NoteTitleText";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { textDirection } from "~/textDirection";
import { NOTE_DRAG_MIME } from "~/lib/noteContext";
import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { useProjects } from "~/state/entities";

import { NoteStatusMark, useNoteStatusLabel } from "./NoteStatusMark";
import { daysAfter, noteProjectId, parseNoteDay, toNoteDay } from "./noteTicket.logic";
import { noteId, type ListedNote } from "./useNotes";

const HIGHLIGHT_MS = 1_500;

/** Why a row is pointed out: it was just added, or it took the place of one that joined it. */
export type RowArrival = "added" | "joined" | "joined-later";

function useClosedLabel(today: string) {
  const gt = useGT();
  const locale = useFormattingLocale();
  return (closedAt: string | null) => {
    if (closedAt === null) return gt({ context: "note status" })`Closed`;
    const closed = new Date(closedAt);
    const day = toNoteDay(closed);
    if (day === today) return gt`Closed today`;
    if (day === toNoteDay(daysAfter(parseNoteDay(today), -1))) return gt`Closed yesterday`;
    const date = closed.toLocaleDateString(locale, {
      calendar: "gregory",
      month: "short",
      day: "numeric",
      ...(day.slice(0, 4) === today.slice(0, 4) ? {} : { year: "numeric" }),
    });
    return gt`Closed ${{ date }}`;
  };
}

export function NoteRowItem(props: {
  note: ListedNote;
  today: string;
  selected: boolean;
  arrival: RowArrival | null;
  onArrivalShown: () => void;
  onOpen: () => void;
}) {
  const { note, arrival, onArrivalShown } = props;
  const { row } = note;
  const gt = useGT();
  const statusLabel = useNoteStatusLabel();
  const closedLabel = useClosedLabel(props.today);
  const ref = useRef<HTMLButtonElement>(null);
  const projectId = noteProjectId(useProjects(), note.environmentId);
  const chip =
    projectId === undefined
      ? null
      : noteChipRefFromEntry({
          environmentId: note.environmentId,
          projectId,
          tracker: NOTES_TRACKER,
          host: NOTES_TRACKER,
          scope: NOTES_TRACKER,
          key: row.key,
          title: row.title,
        });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the row into view and ends its highlight on a timer
  useEffect(() => {
    if (arrival === null) return;
    // One that arrives minutes later must not move the list under him.
    if (arrival !== "joined-later") ref.current?.scrollIntoView({ block: "nearest" });
    const timer = setTimeout(onArrivalShown, HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [arrival, onArrivalShown]);

  const threadTitle = row.source?.threadTitle ?? "";
  const origin = () => {
    if (row.filling) {
      return (
        <span ref={observeVisibleAnimation} className="live-tool-shine">
          {gt`Filling in`}
        </span>
      );
    }
    if (row.status === "picked-up" && row.brokeAgain) return gt`Started by itself`;
    if (row.status === "open" && row.heldTwice) return gt`The fix didn't hold twice`;
    if (row.status === "closed" && row.built !== null && /^#\d+$/.test(row.built.label)) {
      return row.built.label;
    }
    return threadTitle === "" ? null : <bdi>{threadTitle}</bdi>;
  };
  const meta = [
    row.status === "closed" ? closedLabel(row.closedAt) : statusLabel(row),
    origin(),
    row.blocks !== null && row.blocks !== "" && row.status !== "closed"
      ? gt`Blocks ${{ job: row.blocks }}`
      : null,
  ].filter((part) => part !== null);

  return (
    <li>
      <button
        ref={ref}
        type="button"
        data-note-row={noteId({ environmentId: note.environmentId, key: row.key })}
        data-arrival={arrival ?? undefined}
        aria-current={props.selected ? "true" : undefined}
        draggable={chip !== null}
        onDragStart={(event) => {
          if (chip === null) return;
          // A message box drops with "move", and the browser cancels a drop the row did not allow.
          event.dataTransfer.effectAllowed = "copyMove";
          event.dataTransfer.setData(NOTE_DRAG_MIME, encodeNoteDragPayload(chip));
        }}
        onClick={props.onOpen}
        className={cn(
          "grid w-full grid-cols-[auto_minmax(0,1fr)] gap-x-3 px-4 py-2.75 text-start transition-colors duration-200 motion-reduce:transition-none sm:rounded-md sm:px-3 sm:py-2",
          props.selected ? "bg-accent" : "hover:bg-accent/50 active:bg-accent",
          (arrival === "joined" || arrival === "joined-later") && "bg-info/20",
        )}
      >
        <span className="mt-1 sm:mt-0.5">
          <NoteStatusMark status={row.status} />
        </span>
        <span className="min-w-0">
          <span
            dir={textDirection(row.title)}
            className="line-clamp-2 text-pretty text-base wrap-anywhere sm:text-sm"
          >
            <NoteTitleText title={row.title} noteKey={row.key} />
          </span>
          <span
            data-note-meta
            className="mt-0.5 block text-muted-foreground text-sm wrap-anywhere sm:text-xs"
          >
            {meta.map((part, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- the parts keep their places
              <Fragment key={index}>
                {index === 0 ? null : " · "}
                {part}
              </Fragment>
            ))}
          </span>
        </span>
      </button>
    </li>
  );
}
