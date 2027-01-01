import { isAgentNote } from "@t3tools/shared/noteList";
import { useGT } from "gt-react";
import { BotIcon } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";

import { encodeNoteDragPayload } from "~/components/chat/composerMentionDrag";
import { ActivityShimmerOverlay } from "~/components/chat/TimelineRowParts";
import { NoteTitleText } from "~/components/issue/NoteTitleText";
import { CheckboxMark } from "~/components/ui/checkbox";
import { useLongPress } from "~/hooks/useLongPress";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { textDirection } from "~/textDirection";
import { NOTE_DRAG_MIME } from "~/lib/noteContext";
import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { useProjects } from "~/state/entities";

import { NoteStatusMark, useNoteStatusLabel } from "./NoteStatusMark";
import { toNoteDay } from "./noteTicket.logic";
import { noteChip } from "./startChatWithNotes";
import { noteId, type ListedNote } from "./useNotes";

const HIGHLIGHT_MS = 1_500;

/** Why a row is pointed out: it was just added, or it took the place of one that joined it. */
export type RowArrival = "added" | "joined" | "joined-later";

function useRowDate(today: string) {
  const locale = useFormattingLocale();
  return (at: string) => {
    const date = new Date(at);
    return date.toLocaleDateString(locale, {
      calendar: "gregory",
      month: "short",
      day: "numeric",
      ...(toNoteDay(date).slice(0, 4) === today.slice(0, 4) ? {} : { year: "numeric" }),
    });
  };
}

interface Tag {
  readonly id: string;
  readonly text: ReactNode;
  readonly tone?: string | undefined;
}

// A row cuts long values, so hovering one names it in full.
function titleWhenCut(element: HTMLElement, full: string) {
  const cut =
    element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight;
  element.title = cut ? full : "";
}

export function NoteRowItem(props: {
  note: ListedNote;
  today: string;
  /** The repository's name as the list shows it. */
  repository: string | null;
  /** The list mixes authors, so agents' notes are marked. */
  showAuthor: boolean;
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
  const rowDate = useRowDate(props.today);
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

  const agent = props.showAuthor && isAgentNote(row);
  const origin = (): Tag | null => {
    if (row.filling) {
      return {
        id: "filling",
        text: (
          <span ref={observeVisibleAnimation} className="live-tool-shine relative">
            {gt`Filling in`}
            <ActivityShimmerOverlay>{gt`Filling in`}</ActivityShimmerOverlay>
          </span>
        ),
      };
    }
    if (row.status === "picked-up" && row.brokeAgain) {
      return { id: "origin", text: gt`Started by itself` };
    }
    if (row.status === "open" && row.heldTwice) {
      return { id: "origin", text: gt`The fix didn't hold twice` };
    }
    if (row.status === "closed" && row.built !== null && /^#\d+$/.test(row.built.label)) {
      return { id: "origin", text: row.built.label };
    }
    return null;
  };
  const tags = [
    row.status === "picked-up"
      ? { id: "status", text: statusLabel(row), tone: "text-info-foreground" }
      : null,
    origin(),
    row.blocks !== null && row.blocks !== "" && row.status !== "closed"
      ? { id: "blocks", text: gt`Blocks ${{ job: row.blocks }}` }
      : null,
  ].filter((tag): tag is Tag => tag !== null);
  const kind =
    row.kind === "problem"
      ? { id: "kind", text: gt`Problem`, tone: "text-warning-foreground" }
      : row.kind === "idea"
        ? { id: "kind", text: gt`Idea` }
        : null;
  const date = rowDate(
    row.status === "closed" && row.closedAt !== null ? row.closedAt : row.created,
  );
  // A narrow row reads kind, tags, repository, date; a wide one moves the tags after the title.
  const kindPart = {
    id: "kind",
    text: kind?.text,
    tone: kind?.tone,
    place: "order-2 @lg/notes:order-4 @lg/notes:w-16 @lg/notes:shrink-0 @lg/notes:truncate",
  };
  const tagParts = tags.map((tag) => ({
    ...tag,
    place: cn(
      "order-3 @lg/notes:max-w-48 @lg/notes:truncate @lg/notes:text-xs",
      // A job name can run to paragraphs; the opened note has all of it.
      tag.id === "blocks" && "max-w-fit flex-[1_1_6rem] truncate @lg/notes:flex-none",
    ),
  }));
  const endParts = [
    {
      id: "repository",
      text: props.repository,
      tone: undefined,
      place: "order-4 @lg/notes:order-5 @lg/notes:w-22 @lg/notes:shrink-0 @lg/notes:truncate",
    },
    {
      id: "date",
      text: date,
      tone: undefined,
      place:
        "order-5 whitespace-nowrap tabular-nums @lg/notes:order-6 @lg/notes:min-w-12 @lg/notes:shrink-0 @lg/notes:text-end",
    },
  ];
  const first = [kindPart, ...tagParts, ...endParts].find((part) => part.text);
  const renderPart = (part: Tag & { readonly place: string }) =>
    part.text ? (
      <span
        key={part.id}
        data-note-part
        onPointerEnter={
          part.id === "repository" || part.id === "blocks"
            ? (event) => titleWhenCut(event.currentTarget, event.currentTarget.textContent ?? "")
            : undefined
        }
        className={cn(
          "min-w-0 wrap-anywhere",
          part.id !== first?.id &&
            "before:me-1.5 before:text-muted-foreground before:content-['·'] @lg/notes:before:content-none",
          part.place,
          part.tone,
        )}
      >
        {part.text}
      </span>
    ) : (
      // Holds its column open on a wide row.
      <span key={part.id} className={cn("hidden @lg/notes:block", part.place)} />
    );

  return (
    <li className="group relative [contain-intrinsic-size:auto_4.5rem] [content-visibility:auto] @lg/notes:[contain-intrinsic-size:auto_2.25rem]">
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
          "grid w-full select-none grid-cols-[1rem_minmax(0,1fr)] [-webkit-touch-callout:none] gap-x-3 px-4 py-2.75 text-start transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2 motion-reduce:transition-none @lg/notes:min-h-9 @lg/notes:rounded-md @lg/notes:px-3 @lg/notes:py-2",
          props.checked
            ? "bg-accent/50"
            : props.selected
              ? "bg-accent"
              : "group-hover:bg-accent/50 active:bg-accent",
          (arrival === "joined" || arrival === "joined-later") && "bg-info/20",
        )}
      >
        <span className="mt-0.5 flex h-5 items-center justify-center self-start @lg/notes:mt-0">
          {selecting ? (
            <CheckboxMark checked={props.checked === true} variant="contrast" />
          ) : (
            <span className="group-has-focus-visible:invisible pointer-fine:group-hover:invisible">
              <NoteStatusMark status={row.status} />
            </span>
          )}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-muted-foreground text-sm @lg/notes:flex-nowrap @lg/notes:items-baseline @lg/notes:gap-x-0 @lg/notes:text-xs">
          {/* The title clamps by itself, so a long one cannot push the labels out of sight. */}
          <span className="contents @lg/notes:order-1 @lg/notes:flex @lg/notes:min-w-0 @lg/notes:flex-wrap @lg/notes:items-baseline @lg/notes:gap-x-2">
            <span
              data-note-title
              onPointerEnter={(event) => titleWhenCut(event.currentTarget, row.title)}
              dir={textDirection(row.title)}
              className={cn(
                "line-clamp-2 min-w-0 basis-full text-pretty text-base wrap-anywhere @lg/notes:basis-auto @lg/notes:text-sm",
                agent ? "text-muted-foreground" : "text-foreground",
              )}
            >
              <NoteTitleText title={row.title} noteKey={row.key} />
            </span>
            {tagParts.map(renderPart)}
          </span>
          {props.showAuthor ? (
            <span
              className={cn(
                "order-1 shrink-0 @lg/notes:order-0 @lg/notes:me-2 @lg/notes:h-5 @lg/notes:w-4 @lg/notes:items-center @lg/notes:self-start",
                agent ? "flex" : "hidden @lg/notes:flex",
              )}
            >
              {agent ? (
                <>
                  <BotIcon aria-hidden className="size-4" />
                  <span className="sr-only">{gt`From an agent`}</span>
                </>
              ) : null}
            </span>
          ) : null}
          {[kindPart, ...endParts].map(renderPart)}
          <span aria-hidden className="hidden min-w-4 flex-1 @lg/notes:order-3 @lg/notes:block" />
        </span>
      </button>
      {!selecting && (
        <button
          type="button"
          className="pointer-events-none absolute start-0 top-0 flex size-11 items-center justify-center rounded-md opacity-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-has-focus-visible:pointer-events-auto group-has-focus-visible:opacity-100 pointer-fine:group-hover:pointer-events-auto pointer-fine:group-hover:opacity-100 @lg/notes:h-9 @lg/notes:w-10"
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
