import { isAgentNote } from "@t3tools/shared/noteList";
import { useGT } from "gt-react";
import { Fragment, useEffect, useRef } from "react";

import { encodeNoteDragPayload } from "~/components/chat/composerMentionDrag";
import { NoteTitleText } from "~/components/issue/NoteTitleText";
import { CheckboxMark } from "~/components/ui/checkbox";
import { useLongPress } from "~/hooks/useLongPress";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { textDirection } from "~/textDirection";
import { NOTE_DRAG_MIME } from "~/lib/noteContext";
import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { useProjects } from "~/state/entities";

import { NoteKindBadge } from "./NoteKindMenu";
import { NoteStatusMark, useNoteStatusLabel } from "./NoteStatusMark";
import { daysAfter, parseNoteDay, toNoteDay } from "./noteTicket.logic";
import { noteChip } from "./startChatWithNotes";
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
  checked: boolean | null;
  onSelect: (range: boolean) => void;
  arrival: RowArrival | null;
  onArrivalShown: () => void;
  onOpen: () => void;
}) {
  const { note, arrival, onArrivalShown } = props;
  const { row } = note;
  const gt = useGT();
  const selecting = props.checked !== null;
  const hold = useLongPress(() => props.onSelect(false));
  const statusLabel = useNoteStatusLabel();
  const closedLabel = useClosedLabel(props.today);
  const ref = useRef<HTMLButtonElement>(null);
  const chip = noteChip(note, useProjects());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the row into view and ends its highlight on a timer
  useEffect(() => {
    if (arrival === null) return;
    // One that arrives minutes later must not move the list under him.
    if (arrival !== "joined-later") ref.current?.scrollIntoView({ block: "nearest" });
    const timer = setTimeout(onArrivalShown, HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [arrival, onArrivalShown]);

  const locale = useFormattingLocale();
  const date = new Date(row.created).toLocaleDateString(locale, {
    calendar: "gregory",
    month: "short",
    day: "numeric",
  });
  const threadTitle = isAgentNote(row) ? row.source?.threadTitle : null;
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
    return null;
  };
  const meta = [
    threadTitle ? <bdi key="source">{threadTitle}</bdi> : null,
    row.status === "closed" ? closedLabel(row.closedAt) : date,
    row.status === "picked-up" ? statusLabel(row) : null,
    origin(),
    row.blocks !== null && row.blocks !== "" && row.status !== "closed"
      ? gt`Blocks ${{ job: row.blocks }}`
      : null,
  ].filter((part) => part !== null);

  return (
    <li className="group relative">
      <button
        ref={ref}
        type="button"
        data-note-row={noteId({ environmentId: note.environmentId, key: row.key })}
        data-arrival={arrival ?? undefined}
        aria-current={props.selected ? "true" : undefined}
        {...hold}
        aria-pressed={props.checked ?? undefined}
        draggable={!selecting && chip !== null}
        onPointerDown={(event) => {
          event.currentTarget.draggable =
            event.pointerType === "mouse" && !selecting && chip !== null;
          hold.onPointerDown(event);
        }}
        onDragStart={(event) => {
          if (chip === null || selecting || !event.currentTarget.draggable)
            return event.preventDefault();
          // A message box drops with "move", and the browser cancels a drop the row did not allow.
          event.dataTransfer.effectAllowed = "copyMove";
          event.dataTransfer.setData(NOTE_DRAG_MIME, encodeNoteDragPayload(chip));
        }}
        onClick={(event) => (selecting ? props.onSelect(event.shiftKey) : props.onOpen())}
        className={cn(
          "grid w-full select-none grid-cols-[1rem_minmax(0,1fr)] [-webkit-touch-callout:none] gap-x-3 px-4 py-2.75 text-start transition-colors duration-200 motion-reduce:transition-none sm:rounded-md sm:px-3 sm:py-2",
          props.checked
            ? "bg-accent/50"
            : props.selected
              ? "bg-accent"
              : "group-hover:bg-accent/50 active:bg-accent",
          (arrival === "joined" || arrival === "joined-later") && "bg-info/20",
        )}
      >
        <span className="mt-0.5 flex h-5 items-center justify-center sm:mt-0">
          {selecting ? (
            <CheckboxMark checked={props.checked === true} variant="contrast" />
          ) : (
            <span className="group-has-focus-visible:invisible pointer-fine:group-hover:invisible">
              <NoteStatusMark status={row.status} />
            </span>
          )}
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
            className="flex min-h-5.5 items-center gap-1.5 text-muted-foreground text-sm wrap-anywhere sm:min-h-4.5 sm:text-xs"
          >
            {row.kind ? <NoteKindBadge kind={row.kind} /> : null}
            <span className="min-w-0">
              {meta.map((part, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- the parts keep their places
                <Fragment key={index}>
                  {index === 0 ? null : " · "}
                  {part}
                </Fragment>
              ))}
            </span>
          </span>
        </span>
      </button>
      {!selecting && (
        <button
          type="button"
          className="pointer-events-none absolute start-0 top-0 flex size-11 items-center justify-center rounded-md opacity-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-has-focus-visible:pointer-events-auto group-has-focus-visible:opacity-100 pointer-fine:group-hover:pointer-events-auto pointer-fine:group-hover:opacity-100 sm:h-9 sm:w-10"
          aria-label={gt`Select ${{ title: row.title }}`}
          onClick={() => {
            ref.current?.focus({ preventScroll: true });
            props.onSelect(false);
          }}
        >
          <CheckboxMark checked={false} variant="contrast" />
        </button>
      )}
    </li>
  );
}
