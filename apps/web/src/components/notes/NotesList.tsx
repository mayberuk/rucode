import { RegistryContext } from "@effect/atom-react";
import type { NoteAuthorFilter } from "@t3tools/contracts/note";
import { isAgentNote, isByAuthor, type NoteTab } from "@t3tools/shared/noteList";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { Alert, AlertAction, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "~/components/ui/empty";
import { Skeleton } from "~/components/ui/skeleton";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { readHoldingNote } from "~/state/notes";

import { NoteAddLine } from "./NoteAddLine";
import { NoteListFilters } from "./NoteListFilters";
import { repositoryLabels } from "./noteRepositoryLabels.logic";
import { NoteRowItem, type RowArrival } from "./NoteRowItem";
import { noteId, useAddNote, type ListedNote, type NoteRef, type NotesView } from "./useNotes";

const TABS: ReadonlyArray<NoteTab> = ["open", "closed", "someday"];

const refOf = ({ environmentId, row }: ListedNote): NoteRef => ({ environmentId, key: row.key });
export const idOf = (note: ListedNote) => noteId(refOf(note));

interface WorkingNote extends NoteRef {
  readonly filling: boolean;
  readonly agents: boolean;
}

export interface ListChange {
  readonly tab?: NoteTab;
  readonly by?: NoteAuthorFilter;
  /** Present and undefined shows every repository; absent leaves the choice alone. */
  readonly repository?: string | undefined;
}

export function NotesList(props: {
  view: NotesView;
  tab: NoteTab;
  by: NoteAuthorFilter;
  repository: string | undefined;
  today: string;
  selectedId: string | null;
  missing: boolean;
  selection: ReadonlySet<string> | null;
  onSelect: (id: string, range: boolean) => void;
  bar: React.ReactNode;
  onList: (change: ListChange) => void;
  onOpen: (ref: NoteRef) => void;
}) {
  const { view, tab, by, repository } = props;
  const { rows, environments } = view;
  const labelsOfRepositories = repositoryLabels(view.repositories);
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const panelId = useId();
  const [arrived, setArrived] = useState<{ id: string; how: RowArrival } | null>(null);
  const onArrivalShown = useStableCallback(() => setArrived(null));

  const addNote = useAddNote(environments, {
    onAdded: (environmentId, note) => {
      view.showAdded(environmentId, note);
      // The new line has to be in what is shown: it is theirs, open, and in no repository yet.
      if (tab !== "open" || by === "agents" || repository !== undefined) {
        props.onList({
          tab: "open",
          by: by === "agents" ? "yours" : by,
          repository: undefined,
        });
      }
      setArrived({ id: noteId({ environmentId, key: note.key }), how: "added" });
    },
    onUnknown: view.refresh,
  });

  // A row the server is still working on can leave the list because it joined an older note.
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
        if (holder === null || holder.key === note.key) return;
        // He is still looking for the line he just wrote, so follow it out of what is shown.
        if (note.filling && !note.agents) {
          props.onList({
            ...(holder.status === "open" && holder.someday ? { tab: "someday" } : {}),
            ...(isByAuthor(holder, by) ? {} : { by: "all" }),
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

  const labels: Record<NoteTab, string> = {
    open: gt({ context: "note status" })`Open`,
    closed: gt({ context: "note status" })`Closed`,
    someday: gt({ context: "note status" })`Someday`,
  };
  const onTabKey = (event: KeyboardEvent<HTMLElement>) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length]!;
    event.currentTarget.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
    props.onList({ tab: next });
  };

  let content;
  // A new key per page: the observer reports only a change, and a short page has none.
  const more =
    !view.hasMore || view.error !== null ? null : (
      <EndOfList key={view.loaded} onReached={view.loadMore} />
    );
  if (rows.length > 0) {
    content = (
      <div className="pt-2 pb-6">
        <ul>
          {rows.map((note) => {
            const id = idOf(note);
            const name = note.row.repository;
            return (
              <NoteRowItem
                key={id}
                note={note}
                today={props.today}
                repository={name === null ? null : (labelsOfRepositories.get(name) ?? name)}
                showAuthor={by === "all"}
                selected={id === props.selectedId}
                checked={props.selection?.has(id) ?? null}
                onSelect={(range) => props.onSelect(id, range)}
                arrival={arrived?.id === id ? arrived.how : null}
                onArrivalShown={onArrivalShown}
                onOpen={() => props.onOpen(refOf(note))}
              />
            );
          })}
        </ul>
        {more}
      </div>
    );
  } else if (environments.connection === "disconnected") {
    content = <NotesDisconnected />;
  } else if (view.isAwaiting) {
    content = <RowSkeletons label={gt`Loading notes`} count={4} />;
  } else if (view.error !== null) {
    content = (
      <Empty role="alert">
        <EmptyHeader>
          <EmptyTitle>{gt`Could not load notes`}</EmptyTitle>
          <EmptyDescription className="wrap-anywhere">{view.error}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button disabled={view.isReading} onClick={view.refresh}>{gt`Try again`}</Button>
        </EmptyContent>
      </Empty>
    );
  } else if (more !== null) {
    // An older server's first pages can hold none of what was asked for.
    content = more;
  } else {
    content = (
      <p className="px-4 py-6 text-base text-muted-foreground sm:px-3 sm:text-sm">
        {gt`Nothing here`}
      </p>
    );
  }

  return (
    <>
      <div className="shrink-0 sm:ps-(--workspace-gutter-start) sm:pe-(--workspace-gutter-end)">
        <div className="@container/note-filters mx-auto w-full max-w-184">
          <div className="flex flex-wrap items-end gap-x-6 gap-y-2 border-border border-b px-4 sm:gap-x-5 sm:px-3">
            <div
              role="tablist"
              aria-label={gt({ context: "page title, list of notes" })`Notes`}
              onKeyDown={onTabKey}
              className="flex gap-6 sm:gap-5"
            >
              {TABS.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  id={`${panelId}-${name}`}
                  data-tab={name}
                  aria-selected={name === tab}
                  aria-controls={panelId}
                  tabIndex={name === tab ? 0 : -1}
                  onClick={() => props.onList({ tab: name })}
                  className={cn(
                    "-mb-px h-11 border-transparent border-b-2 text-base transition-colors sm:h-9 sm:text-sm",
                    name === tab
                      ? "border-foreground font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {labels[name]}
                </button>
              ))}
            </div>
            <NoteListFilters
              by={by}
              repository={repository}
              repositories={view.repositories}
              labels={labelsOfRepositories}
              counts={view.counts}
              onBy={(next) => props.onList({ by: next })}
              onRepository={(next) => props.onList({ repository: next })}
            />
          </div>
        </div>
      </div>
      <div
        key={tab}
        id={panelId}
        role="tabpanel"
        aria-labelledby={`${panelId}-${tab}`}
        className="min-h-0 flex-1 scrollbar-gutter-both overflow-y-auto overscroll-contain sm:px-3.5"
      >
        <div className="@container/notes mx-auto flex min-h-full w-full max-w-184 flex-col">
          {props.missing ? (
            <Notice>
              <Alert size="compact">
                <AlertDescription>{gt`Note not found`}</AlertDescription>
              </Alert>
            </Notice>
          ) : null}
          {rows.length > 0 &&
          (environments.connection === "disconnected" || view.offline.length > 0) ? (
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
          ) : null}
          {rows.length > 0 && view.error !== null ? (
            <Notice>
              <Alert variant="error" size="compact">
                <AlertDescription className="wrap-anywhere">
                  {view.failedMachine && <bdi>{view.failedMachine} · </bdi>}
                  <span>{view.error}</span>
                </AlertDescription>
                <AlertAction>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={view.isReading}
                    onClick={view.refresh}
                  >
                    {gt`Try again`}
                  </Button>
                </AlertAction>
              </Alert>
            </Notice>
          ) : null}
          {content}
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

function Notice(props: { children: React.ReactNode }) {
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
        <EmptyDescription>
          <T>Notes need a connected environment. Connect one, or update its RuCode server.</T>
        </EmptyDescription>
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
