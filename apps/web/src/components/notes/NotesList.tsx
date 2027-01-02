import { RegistryContext } from "@effect/atom-react";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NoteAuthorFilter } from "@t3tools/contracts/note";
import { isAgentNote, noteTab, type NoteTab } from "@t3tools/shared/noteList";
import { messageMatcher, messageSearchTokens } from "@t3tools/shared/paletteSearch";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, FolderIcon } from "lucide-react";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { Alert, AlertAction, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import { Skeleton } from "~/components/ui/skeleton";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { readHoldingNote } from "~/state/notes";

import { NoteAddLine } from "./NoteAddLine";
import { NoteListFilters } from "./NoteListFilters";
import { NOTE_LISTS, type NoteListName } from "./noteGrouping.logic";
import { repositoryLabels } from "./noteRepositoryLabels.logic";
import { NOTE_ROW_CLASS, NoteRowItem, type RowArrival } from "./NoteRowItem";
import { useNoteListLabels, type NoteGroup, type useNoteSections } from "./useNoteSections";
import { noteId, useAddNote, type ListedNote, type NoteRef, type NotesView } from "./useNotes";
import type { useNoteSearch } from "./useNoteSearch";

const refOf = ({ environmentId, row }: ListedNote): NoteRef => ({ environmentId, key: row.key });
export const idOf = (note: ListedNote) => noteId(refOf(note));

const TAB_FILTERS = {
  yours: { tab: "open", by: "yours" },
  agents: { tab: "open", by: "agents" },
  someday: { tab: "someday", by: "all" },
  closed: { tab: "closed", by: "all" },
} as const;

interface WorkingNote extends NoteRef {
  readonly filling: boolean;
  readonly agents: boolean;
}

export interface ListChange {
  readonly tab?: NoteTab;
  readonly by?: NoteAuthorFilter;
  readonly repository?: string | undefined;
}

export function NotesList(props: {
  view: NotesView;
  list: NoteListName | "all";
  sections: ReturnType<typeof useNoteSections>;
  search: ReturnType<typeof useNoteSearch>;
  labelsOfRepositories: ReadonlyMap<string, string>;
  query: string;
  onQuery: (query: string) => void;
  byRepository: boolean;
  repository: string | undefined;
  now: Date;
  selectedId: string | null;
  missing: boolean;
  selection: ReadonlySet<string> | null;
  onSelect: (id: string, range: boolean) => void;
  onSelectFolder: (notes: ReadonlyArray<ListedNote>) => void;
  isFolderOpen: (key: string | null) => boolean;
  onToggleFolder: (key: string | null) => void;
  bar: ReactNode;
  onList: (change: ListChange) => void;
  onOpen: (ref: NoteRef) => void;
  onOpenChat: (ref: NoteRef, threadId: ThreadId) => void;
}) {
  const { view, list, repository, labelsOfRepositories } = props;
  const { rows, environments } = view;
  const { sections, work, firstDay } = props.sections;
  const searching = props.query.trim() !== "";
  const gt = useGT();
  const labels = useNoteListLabels();
  const registry = useContext(RegistryContext);
  const panelId = useId();
  const [arrived, setArrived] = useState<{ id: string; how: RowArrival } | null>(null);
  const onArrivalShown = useStableCallback(() => setArrived(null));

  const addNote = useAddNote(environments, {
    onAdded: (environmentId, note) => {
      view.showAdded(environmentId, note);
      props.onQuery("");
      if ((list !== "yours" && list !== "all") || repository !== undefined) {
        props.onList({ tab: "open", by: "yours", repository: undefined });
      }
      setArrived({ id: noteId({ environmentId, key: note.key }), how: "added" });
    },
    onUnknown: view.refresh,
  });

  const working = JSON.stringify(
    rows.flatMap(({ environmentId, row }): ReadonlyArray<WorkingNote> =>
      row.filling || row.checking
        ? [{ environmentId, key: row.key, filling: row.filling, agents: isAgentNote(row) }]
        : [],
    ),
  );
  const watched = useRef<{ working: string; listKey: string } | null>(null);
  const followJoined = useEffectEvent((now: { working: string; listKey: string }) => {
    const before = watched.current;
    watched.current = now;
    if (before?.listKey !== now.listKey) return;
    const listed = new Set(rows.map(idOf));
    for (const note of JSON.parse(before.working) as ReadonlyArray<WorkingNote>) {
      if (listed.has(noteId(note))) continue;
      void readHoldingNote(registry, note).then((holder) => {
        if (holder === null || holder.key === note.key || watched.current?.listKey !== now.listKey)
          return;
        if (note.filling && !note.agents) {
          const tab = noteTab(holder);
          props.onList({
            tab,
            by: tab === "open" ? (isAgentNote(holder) ? "agents" : "yours") : "all",
            ...(repository === undefined || holder.repository === repository
              ? {}
              : { repository: undefined }),
          });
        }
        setArrived({
          id: noteId({ environmentId: note.environmentId, key: holder.key }),
          how: note.filling ? "joined" : "joined-later",
        });
      });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server where a row went once a new answer leaves it out
  useEffect(() => followJoined({ working, listKey: view.listKey }), [working, view.listKey]);

  const counts = {
    yours: view.counts.open?.yours,
    agents: view.counts.open?.agents,
    someday: view.counts.someday && view.counts.someday.yours + view.counts.someday.agents,
    closed: view.counts.closed && view.counts.closed.yours + view.counts.closed.agents,
  };
  const onTabKey = (event: KeyboardEvent<HTMLElement>) => {
    const key = event.key;
    const step = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
    if (step === 0 && key !== "Home" && key !== "End") return;
    event.preventDefault();
    const direction = getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1;
    const current = list === "all" ? 0 : NOTE_LISTS.indexOf(list);
    const next =
      NOTE_LISTS[
        key === "Home"
          ? 0
          : key === "End"
            ? NOTE_LISTS.length - 1
            : (current + step * direction + NOTE_LISTS.length) % NOTE_LISTS.length
      ]!;
    event.currentTarget.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
    props.onList(TAB_FILTERS[next]);
  };

  const searched = messageSearchTokens(props.query);
  const finders = (searched.exact ? [props.query] : searched.words).map(messageMatcher);
  // A note filed without an owner does not make the one repository of that name ambiguous.
  const rowLabels = repositoryLabels(
    [...labelsOfRepositories.keys()].filter((name) => name.includes("/")),
  );
  // A searched word can match only the owner, which the short name leaves out.
  const repositoryShown = (repository: string) => {
    const label = rowLabels.get(repository) ?? repository;
    return finders.some((find) => find(repository) !== null && find(label) === null)
      ? repository
      : label;
  };
  const showsOwner = [...labelsOfRepositories.keys()].some((name) =>
    repositoryShown(name).includes("/"),
  );
  const renderRows = (notes: ReadonlyArray<ListedNote>, showRepository: boolean) =>
    notes.map((note) => {
      const id = idOf(note);
      const repository = note.row.repository;
      const chat = work.get(id);
      return (
        <NoteRowItem
          key={id}
          note={note}
          now={props.now}
          firstDay={firstDay}
          repository={repository === null ? null : repositoryShown(repository)}
          showRepository={showRepository}
          wideRepository={showsOwner}
          showAuthor={list === "all"}
          work={chat}
          query={props.query.trim()}
          selected={id === props.selectedId}
          checked={props.selection?.has(id) ?? null}
          onSelect={(range) => props.onSelect(id, range)}
          arrival={arrived?.id === id ? arrived.how : null}
          onArrivalShown={onArrivalShown}
          onOpen={() => props.onOpen(refOf(note))}
          onOpenChat={chat ? () => props.onOpenChat(refOf(note), chat.threadId) : null}
        />
      );
    });
  const displayed = sections.length > 0;
  const pending = searching
    ? props.search.loading || environments.connection === "connecting"
    : view.isAwaiting;
  const error = searching ? (props.search.failed ? gt`Could not search notes` : null) : view.error;
  const refresh = searching ? props.search.refresh : view.refresh;
  const more =
    searching ||
    !view.hasMore ||
    view.error !== null ||
    props.byRepository ||
    list === "agents" ? null : (
      <EndOfList key={view.loaded} onReached={view.loadMore} />
    );
  const empty = searching
    ? gt`No matches`
    : list === "yours" || list === "all"
      ? gt`No open notes`
      : gt`Nothing here`;

  return (
    <>
      <div className="shrink-0 sm:ps-(--workspace-gutter-start) sm:pe-(--workspace-gutter-end)">
        <div className="mx-auto w-full max-w-184 border-border border-b">
          <div
            className={cn("flex items-center gap-2 px-4 sm:px-0", searching ? "pb-2.5" : "pb-1")}
          >
            <NoteListFilters
              query={props.query}
              onQuery={props.onQuery}
              repository={repository}
              repositories={view.repositories}
              labels={labelsOfRepositories}
              showRepository={!props.byRepository || repository !== undefined}
              onRepository={(value) => props.onList({ repository: value })}
            />
          </div>
          {!searching && (
            <div
              role="tablist"
              aria-label={gt({ context: "page title, list of notes" })`Notes`}
              onKeyDown={onTabKey}
              className="flex flex-wrap gap-x-4 px-4 sm:gap-x-5 sm:px-3"
            >
              {NOTE_LISTS.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  id={`${panelId}-${name}`}
                  data-tab={name}
                  aria-selected={name === list}
                  aria-controls={panelId}
                  tabIndex={name === list || (list === "all" && name === "yours") ? 0 : -1}
                  onClick={() => props.onList(TAB_FILTERS[name])}
                  className={cn(
                    "-mb-px flex h-11 items-center gap-1.5 whitespace-nowrap border-transparent border-b-2 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none sm:h-9",
                    name === list
                      ? "border-foreground font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {labels[name]}
                  {!!counts[name] && (
                    <span
                      className={cn(
                        "font-normal text-muted-foreground tabular-nums",
                        name === "closed" && "max-sm:hidden",
                      )}
                    >
                      {counts[name]}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      <div
        key={searching ? "search" : list}
        id={panelId}
        role={searching || list === "all" ? "region" : "tabpanel"}
        aria-label={
          searching ? gt`Search results` : list === "all" ? gt`All open notes` : undefined
        }
        aria-labelledby={searching || list === "all" ? undefined : `${panelId}-${list}`}
        aria-busy={pending}
        className="min-h-0 flex-1 scrollbar-gutter-both overflow-y-auto overscroll-contain sm:px-3.5"
      >
        <div className="@container/notes mx-auto flex min-h-full w-full max-w-184 flex-col pt-1.5 pb-4">
          {props.missing && (
            <Notice>
              <Alert size="compact">
                <AlertDescription>{gt`Note not found`}</AlertDescription>
              </Alert>
            </Notice>
          )}
          {displayed && (environments.connection === "disconnected" || view.offline.length > 0) && (
            <Notice>
              <Alert variant="warning" size="compact">
                <AlertDescription className="wrap-anywhere">
                  <span>{gt`Not connected`}</span> <bdi>{view.offline.join(", ")}</bdi>
                </AlertDescription>
                <AlertAction>
                  <OpenEnvironments />
                </AlertAction>
              </Alert>
            </Notice>
          )}
          {error !== null && (
            <Notice>
              <Alert variant="error" size="compact">
                <AlertDescription className="wrap-anywhere">
                  {!searching && view.failedMachine && <bdi>{view.failedMachine} · </bdi>}
                  {!displayed && !searching && (
                    <>
                      <span>{gt`Could not load notes`}</span>
                      <span aria-hidden> · </span>
                    </>
                  )}
                  <span>{error}</span>
                </AlertDescription>
                <AlertAction>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={pending}
                    onClick={refresh}
                  >{gt`Try again`}</Button>
                </AlertAction>
              </Alert>
            </Notice>
          )}
          {list === "all" && !searching && <SectionHeading label={gt`All open notes`} />}
          {sections.map((section) => (
            <section key={section.key} className="pb-3">
              <SectionHeading label={section.label} count={section.count} />
              {section.folders ? (
                section.folders.map((folder) => (
                  <RepositoryFolder
                    key={folder.key ?? ""}
                    folder={folder}
                    open={props.isFolderOpen(folder.key)}
                    selection={props.selection}
                    selectable={!view.hasMore && view.error === null}
                    onToggle={() => props.onToggleFolder(folder.key)}
                    onSelect={() => props.onSelectFolder(folder.notes)}
                  >
                    {props.isFolderOpen(folder.key) && renderRows(folder.notes, false)}
                  </RepositoryFolder>
                ))
              ) : (
                <ul>{renderRows(section.notes, section.showRepository !== false)}</ul>
              )}
            </section>
          ))}
          {!displayed && environments.connection === "disconnected" ? (
            <NotesDisconnected />
          ) : pending &&
            (!displayed ||
              (!searching && view.hasMore && (list === "agents" || props.byRepository))) ? (
            <RowSkeletons label={gt`Loading notes`} count={displayed ? 1 : 4} />
          ) : (
            !displayed &&
            error === null &&
            more === null && (
              <p className="px-4 py-6 text-base text-muted-foreground sm:px-3 sm:text-sm">
                {empty}
              </p>
            )
          )}
          {more}
          {searching && props.search.hasMore && (
            <div className="px-4 py-2 sm:px-3">
              <Button
                size="sm"
                variant="secondary"
                disabled={pending}
                onClick={props.search.loadMore}
              >{gt`More results`}</Button>
            </div>
          )}
        </div>
      </div>
      <div className="shrink-0 pb-safe sm:ps-(--workspace-gutter-start) sm:pe-(--workspace-gutter-end)">
        <div className="mx-auto w-full max-w-184 px-2.5 pt-1.5 pb-2.5 sm:px-0 sm:pb-5">
          {props.bar ?? (
            <NoteAddLine
              environmentId={addNote.environmentId}
              onSave={(said) => void addNote.save(said)}
            />
          )}
        </div>
      </div>
    </>
  );
}

function SectionHeading({ label, count }: { label: string; count?: number | undefined }) {
  return (
    <h2 className="flex h-8 items-center gap-2 px-4 font-medium text-muted-foreground text-xs @lg/notes:px-3">
      <bdi className="truncate">{label}</bdi>
      {count === undefined ? null : <span className="font-normal tabular-nums">{count}</span>}
    </h2>
  );
}

function RepositoryFolder(props: {
  folder: NoteGroup;
  open: boolean;
  selection: ReadonlySet<string> | null;
  selectable: boolean;
  onToggle: () => void;
  onSelect: () => void;
  children: ReactNode;
}) {
  const gt = useGT();
  const { folder, open, selection } = props;
  const folderId = useId();
  const selected = selection ? folder.notes.filter((note) => selection.has(idOf(note))).length : 0;
  return (
    <div>
      <div className="relative">
        {selection && (
          <label className="absolute inset-y-0 start-0 z-10 flex w-11 cursor-pointer items-center ps-4 @lg/notes:w-10 @lg/notes:ps-3">
            <Checkbox
              variant="contrast"
              aria-label={gt`Select all in ${{ repository: folder.label }}`}
              checked={selected === folder.notes.length}
              indeterminate={selected > 0 && selected < folder.notes.length}
              disabled={!props.selectable}
              onCheckedChange={props.onSelect}
            />
          </label>
        )}
        <button
          type="button"
          aria-expanded={open}
          aria-controls={folderId}
          onClick={props.onToggle}
          className={cn(NOTE_ROW_CLASS, "items-center text-muted-foreground hover:bg-accent/50")}
        >
          <span className="flex h-5 items-center justify-center">
            {!selection && <FolderIcon aria-hidden className="size-4 text-icon-muted" />}
          </span>
          <span className="flex min-w-0 items-center gap-2 text-base @lg/notes:text-sm">
            <bdi className="flex-1 truncate font-medium text-foreground">{folder.label}</bdi>
            <span className="text-sm tabular-nums @lg/notes:text-xs">{folder.notes.length}</span>
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 motion-safe:transition-transform",
                !open && "-rotate-90 rtl:rotate-90",
              )}
            />
          </span>
        </button>
      </div>
      <ul id={folderId} hidden={!open} className="ps-7">
        {open && props.children}
      </ul>
    </div>
  );
}

function Notice(props: { children: ReactNode }) {
  return <div className="px-4 pt-3 sm:px-3">{props.children}</div>;
}

function OpenEnvironments() {
  return (
    <Button size="xs" variant="outline" render={<Link to="/settings/connections" />}>
      <T>Open Environments</T>
    </Button>
  );
}

export function NotesDisconnected() {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>
          <T>Notes unavailable</T>
        </EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        <Button size="sm" render={<Link to="/settings/connections" />}>
          <T>Open Environments</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

function RowSkeletons(props: { label: string; count: number }) {
  return (
    <div role="status" aria-label={props.label} className="py-1.5 sm:py-2">
      {Array.from({ length: props.count }, (_, index) => (
        <div key={index} className="flex gap-3 px-4 py-3 sm:px-3 sm:py-2.5">
          <Skeleton shape="pill" className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className={cn("h-3.5", index % 2 === 0 ? "w-3/5" : "w-2/5")} />
            <Skeleton className="h-3 w-32" />
          </div>
        </div>
      ))}
    </div>
  );
}

function EndOfList(props: { onReached: () => void }) {
  const gt = useGT();
  const onReached = useStableCallback(props.onReached);
  const observe = (node: HTMLElement | null) => {
    if (node === null) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onReached();
    });
    observer.observe(node);
    return () => observer.disconnect();
  };
  return (
    <div ref={observe}>
      <RowSkeletons label={gt`Loading notes`} count={1} />
    </div>
  );
}
