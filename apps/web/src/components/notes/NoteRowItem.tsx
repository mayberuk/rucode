import { isAgentNote } from "@t3tools/shared/noteList";
import { findSearchTokenRanges, splitSearchText } from "@t3tools/shared/paletteSearch";
import { useGT } from "gt-react";
import { BotIcon, MessageSquareIcon } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";

import { encodeNoteDragPayload } from "~/components/chat/composerMentionDrag";
import { NoteTitleText, useNoteTitleText } from "~/components/issue/NoteTitleText";
import { TopStatusIcon } from "~/components/sidebar/threadRunStatus";
import { Button } from "~/components/ui/button";
import { CheckboxMark } from "~/components/ui/checkbox";
import { useLongPress } from "~/hooks/useLongPress";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { NOTE_DRAG_MIME } from "~/lib/noteContext";
import { cn } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { textDirection } from "~/textDirection";

import { noteDate, noteDateWithYear, noteRecency } from "./noteGrouping.logic";
import { NoteStatusMark, useNoteStatusLabel } from "./NoteStatusMark";
import { noteChip } from "./startChatWithNotes";
import { noteId, type ListedNote } from "./useNotes";
import type { NoteWork } from "./useNoteSections";

const HIGHLIGHT_MS = 1_500;
export type RowArrival = "added" | "joined" | "joined-later";

export const NOTE_ROW_CLASS =
  "grid w-full select-none grid-cols-[1rem_minmax(0,1fr)] gap-x-3 px-4 py-2.75 text-start transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2 motion-reduce:transition-none @lg/notes:min-h-9 @lg/notes:rounded-md @lg/notes:px-3 @lg/notes:py-2";

function Mark({ text, query }: { text: string; query: string }) {
  return splitSearchText(text, findSearchTokenRanges(text, query)).map((part) =>
    part.highlighted ? (
      <mark key={part.start} className="rounded-sm bg-warning/25 text-foreground">
        {part.text}
      </mark>
    ) : (
      part.text
    ),
  );
}

function NoteTime({ at, now, firstDay }: { at: string; now: Date; firstDay: string }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const date = new Date(at);
  const mode = noteRecency(at, now, firstDay);
  const hours = Math.floor((now.getTime() - date.getTime()) / 3_600_000);
  const full = date.toLocaleString(locale);
  const label =
    mode === "hours"
      ? hours < 1
        ? gt`Now`
        : new Intl.NumberFormat(locale, {
            style: "unit",
            unit: "hour",
            unitDisplay: "narrow",
          }).format(hours)
      : date.toLocaleDateString(locale, {
          calendar: "gregory",
          ...(mode === "weekday"
            ? { weekday: "short" }
            : {
                month: "short",
                day: "numeric",
                ...(noteDateWithYear(date, now) ? { year: "numeric" } : {}),
              }),
        });
  return (
    <time
      dateTime={at}
      aria-label={full}
      className="shrink-0 whitespace-nowrap tabular-nums @lg/notes:inline-block @lg/notes:min-w-12 @lg/notes:text-end"
    >
      {label}
    </time>
  );
}

function titleWhenCut(element: HTMLElement, full: string) {
  element.title =
    element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight
      ? full
      : "";
}

export function NoteRowItem(props: {
  note: ListedNote;
  now: Date;
  firstDay: string;
  repository: string | null;
  showRepository: boolean;
  /** The same for every row, so the columns line up. */
  readonly wideRepository?: boolean;
  showAuthor: boolean;
  work: NoteWork | undefined;
  query: string;
  selected: boolean;
  checked: boolean | null;
  onSelect: (range: boolean) => void;
  arrival: RowArrival | null;
  onArrivalShown: () => void;
  onOpen: () => void;
  onOpenChat: (() => void) | null;
}) {
  const { note, arrival, onArrivalShown, query, work } = props;
  const { row } = note;
  const gt = useGT();
  const selecting = props.checked !== null;
  const hold = useLongPress(() => props.onSelect(false));
  const statusLabel = useNoteStatusLabel();
  const title = useNoteTitleText()(row.title, row.key);
  const ref = useRef<HTMLButtonElement>(null);
  const chip = noteChip(note, useProjects());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls to a new or joined note and clears its highlight
  useEffect(() => {
    if (arrival === null) return;
    if (arrival !== "joined-later") ref.current?.scrollIntoView({ block: "nearest" });
    const timer = setTimeout(onArrivalShown, HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [arrival, onArrivalShown]);

  const ready = work?.state === "ready";
  const showChat = !query && work?.title != null && !ready;
  const openChat = !query && ready && !selecting ? props.onOpenChat : null;
  const agent = props.showAuthor && isAgentNote(row);
  const problem = row.kind === "problem" && (!work || query !== "");
  const repository = props.showRepository ? props.repository : null;
  const tags: ReactNode[] = [
    row.filling ? gt`Filling in` : null,
    row.status === "picked-up" && row.brokeAgain ? gt`Started by itself` : null,
    row.status === "open" && row.heldTwice ? gt`The fix didn't hold twice` : null,
    row.status === "closed" && row.built !== null && /^#\d+$/.test(row.built.label)
      ? row.built.label
      : null,
    row.blocks && row.status !== "closed" ? gt`Blocks ${{ job: row.blocks }}` : null,
  ].filter(Boolean);
  const hasMetadata = showChat || Boolean(repository) || problem || tags.length > 0;
  const time =
    ready && !query ? null : (
      <NoteTime at={noteDate(row)} now={props.now} firstDay={props.firstDay} />
    );

  return (
    <li
      className={cn(
        "group/note-row relative @lg/notes:[contain-intrinsic-size:auto_2.25rem] @lg/notes:[content-visibility:auto]",
        openChat && "@lg/notes:flex @lg/notes:items-center",
      )}
    >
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
          event.dataTransfer.effectAllowed = "copyMove";
          event.dataTransfer.setData(NOTE_DRAG_MIME, encodeNoteDragPayload(chip));
        }}
        onClick={(event) => (selecting ? props.onSelect(event.shiftKey) : props.onOpen())}
        className={cn(
          NOTE_ROW_CLASS,
          "min-w-0 flex-1 [-webkit-touch-callout:none]",
          openChat && "max-sm:pb-1",
          props.selected ? "bg-accent" : "hover:bg-accent/50 active:bg-accent",
          (arrival === "joined" || arrival === "joined-later") && "bg-info/20",
        )}
      >
        <span className="mt-0.5 flex h-5 items-center justify-center self-start @lg/notes:mt-0">
          {selecting ? (
            <CheckboxMark checked={props.checked === true} variant="contrast" />
          ) : (
            <span className="group-has-focus-visible/note-row:invisible pointer-fine:group-hover/note-row:invisible">
              {ready ? (
                <TopStatusIcon icon="done" className="size-4 text-success-foreground" />
              ) : (
                <NoteStatusMark status={row.status} />
              )}
            </span>
          )}
          <span className="sr-only">
            {ready
              ? gt`Ready to check`
              : work?.state === "working"
                ? gt`Being worked on`
                : statusLabel(row)}
          </span>
        </span>
        <span
          className={cn(
            "flex min-w-0 items-baseline text-muted-foreground text-sm @lg/notes:flex-nowrap @lg/notes:gap-x-4 @lg/notes:text-xs",
            hasMetadata ? "flex-wrap gap-x-1.5" : "gap-x-3",
          )}
        >
          <span
            className={cn(
              "min-w-0 @lg/notes:flex-1 @lg/notes:basis-auto",
              hasMetadata ? "basis-full" : "flex-1",
            )}
          >
            <span
              data-note-title
              dir={textDirection(title)}
              onPointerEnter={(event) => titleWhenCut(event.currentTarget, title)}
              className="line-clamp-2 text-pretty text-base text-foreground wrap-anywhere @lg/notes:text-sm"
            >
              {agent && (
                <>
                  <BotIcon aria-hidden className="me-1 inline size-3.5 align-text-bottom" />
                  <span className="sr-only">{gt`From an agent`}</span>
                </>
              )}
              {query ? (
                <Mark text={title} query={query} />
              ) : (
                <NoteTitleText title={row.title} noteKey={row.key} />
              )}
            </span>
            {query && note.snippet && (
              <span dir="auto" className="block truncate">
                <Mark text={note.snippet} query={query} />
              </span>
            )}
          </span>
          <span className="contents @lg/notes:flex @lg/notes:max-w-1/2 @lg/notes:shrink-0 @lg/notes:items-baseline @lg/notes:gap-x-4">
            {[...tags, problem ? gt`Problem` : null].map((tag, i) =>
              tag !== null ? (
                <span
                  key={String(tag)}
                  data-note-part
                  className={cn(
                    "min-w-0 max-w-3/4 truncate @lg/notes:max-w-44",
                    i === tags.length && "shrink-0 text-warning-foreground",
                  )}
                  onPointerEnter={(event) => titleWhenCut(event.currentTarget, String(tag))}
                >
                  <span>{tag}</span>
                  {i < tags.length - 1 ||
                  (i < tags.length && problem) ||
                  repository ||
                  showChat ||
                  time ? (
                    <span aria-hidden className="ms-1.5 @lg/notes:hidden">
                      ·
                    </span>
                  ) : null}
                </span>
              ) : null,
            )}
          </span>
          {showChat && (
            <>
              <span
                data-note-part
                className="flex min-w-0 max-w-[75%] items-baseline gap-1.5 @lg/notes:w-50 @lg/notes:max-w-[42%] @lg/notes:shrink-0"
              >
                <MessageSquareIcon aria-hidden className="size-3.5 shrink-0 self-center" />
                <bdi className="truncate">{work.title}</bdi>
              </span>
              <span aria-hidden className="@lg/notes:hidden">
                ·
              </span>
            </>
          )}
          {props.showRepository && (
            <span
              className={cn(
                "contents @lg/notes:block @lg/notes:shrink-0",
                props.wideRepository ? "@lg/notes:w-36" : "@lg/notes:w-20",
              )}
            >
              {repository && (
                <>
                  <bdi
                    data-note-part
                    className="max-w-[70%] truncate @lg/notes:block @lg/notes:max-w-none"
                  >
                    {query ? <Mark text={repository} query={query} /> : repository}
                  </bdi>
                  <span aria-hidden className="@lg/notes:hidden">
                    ·
                  </span>
                </>
              )}
            </span>
          )}
          {time && (
            <span data-note-part className="shrink-0">
              {time}
            </span>
          )}
        </span>
      </button>
      {openChat && (
        <div className="flex shrink-0 ps-11 pb-2.75 @lg/notes:ps-0 @lg/notes:pe-3 @lg/notes:pb-0">
          <Button size="xs" variant="secondary" onClick={openChat}>{gt`Open chat`}</Button>
        </div>
      )}
      {!selecting && (
        <button
          type="button"
          className="pointer-events-none absolute start-0 top-0 flex size-11 items-center justify-center rounded-md opacity-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-has-focus-visible/note-row:pointer-events-auto group-has-focus-visible/note-row:opacity-100 pointer-fine:group-hover/note-row:pointer-events-auto pointer-fine:group-hover/note-row:opacity-100 @lg/notes:h-9 @lg/notes:w-10"
          aria-label={gt`Select ${{ title }}`}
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
