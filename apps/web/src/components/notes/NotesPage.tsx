import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Note, NoteAuthorFilter, NoteSource } from "@t3tools/contracts/note";
import type { NoteTab } from "@t3tools/shared/noteList";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { useBlocker, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { ArrowLeftIcon, EllipsisIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useOpenLink } from "~/browser/useOpenLink";
import { NOTE_ACTION_DEADLINE_MS, settleWithin } from "~/components/issue/noteSelection.logic";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "~/components/ui/empty";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { SidebarInset } from "~/components/ui/sidebar";
import { Skeleton } from "~/components/ui/skeleton";
import { toastManager } from "~/components/ui/toast";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { registerCommands } from "~/shortcuts/dispatcher";
import { useProjects } from "~/state/entities";
import { noteEnvironment } from "~/state/notes";
import { useDebouncedValue } from "~/state/queries";
import { buildThreadRouteParams } from "~/threadRoutes";

import { NoteEditForm, useNoteEditor, type NoteEditor } from "./NoteEditForm";
import { FiveAtATime } from "./FiveAtATime";
import {
  NO_NOTES_SELECTED,
  selectRangeTo,
  toggleNote,
  type NoteSelection,
} from "./noteSelection.logic";
import { NoteSelectionBar, SelectedCount } from "./NoteSelectionBar";
import { bulkNoteTab } from "./noteGrouping.logic";
import { repositoryLabels } from "./noteRepositoryLabels.logic";
import { useNoteSearch } from "./useNoteSearch";
import { useNoteSections } from "./useNoteSections";
import { idOf, NotesDisconnected, NotesList, type ListChange } from "./NotesList";
import { notesSearchFromUrl, openNoteOf, type NotesSearch } from "./notesSearch.logic";
import { NoteTicket } from "./NoteTicket";
import { toNoteDay } from "./noteTicket.logic";
import { openNoteSource } from "./openNoteSource";
import {
  noteErrorReason,
  noteId,
  useFiveNotes,
  useHeldNote,
  useNoteActions,
  useNotes,
  type ListedNote,
  type NoteRef,
  type NotesEnvironments,
} from "./useNotes";

declare module "@tanstack/react-router" {
  interface HistoryState {
    noteOpenedFromList?: boolean;
  }
}

/** What the list shows, kept while a note or Five at a time opens over it. */
const listOf = ({ tab, by, repository }: NotesSearch) => ({ tab, by, repository });

/** Below this the ticket covers the list; from here on the two stand side by side. */
const BESIDE_MIN_PX = 960;

const NO_SEARCH: NotesSearch = {
  tab: undefined,
  by: undefined,
  repository: undefined,
  five: undefined,
  environmentId: undefined,
  projectId: undefined,
  key: undefined,
};

type HeldNote = ReturnType<typeof useHeldNote>;
type Command = Promise<AtomCommandResult<Note, unknown>>;

function useOpenThread() {
  const navigate = useNavigate();
  return (environmentId: EnvironmentId, threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
}

interface Picking {
  linkId: string | null;
  selection: NoteSelection;
  notes: ReadonlyMap<string, ListedNote>;
  pending: symbol | null;
}

export function NotesPage() {
  const navigate = useNavigate();
  const router = useRouter();
  const { history } = router;
  const search = useSearch({ from: "/_chat/notes" });
  const now = new Date(`${useNowMinute()}:00Z`);
  const today = toNoteDay(now);
  const beside = useMediaQuery({ min: BESIDE_MIN_PX });
  const tab: NoteTab = search.tab ?? "open";
  const by: NoteAuthorFilter = search.by ?? defaultAuthor(tab);
  const list = tab === "open" ? by : tab;
  const [query, setQuery] = useState("");
  const [byRepository, setByRepository] = useState(false);
  const [folders, setFolders] = useState<ReadonlyMap<string | null, boolean>>(new Map());
  const searching = query.trim() !== "";
  const deferredQuery = useDebouncedValue(query.trim(), 120);
  const view = useNotes(
    tab,
    today,
    { by, repository: search.repository },
    !searching && (list === "agents" || byRepository),
  );
  const { environments } = view;
  const matches = useNoteSearch(deferredQuery, environments.connected, search.repository);
  const rows = searching ? (query.trim() === deferredQuery ? matches.matches : []) : view.rows;
  const labels = repositoryLabels([
    ...new Set([...view.repositories, ...rows.flatMap(({ row }) => row.repository ?? [])]),
  ]);
  const presentation = useNoteSections({
    notes: rows,
    labelsOfRepositories: labels,
    search: searching,
    byRepository,
    list,
    now,
  });
  const firstFolder = presentation.sections.find((section) => section.folders)?.folders?.[0];
  const isFolderOpen = (key: string | null) => folders.get(key) ?? key === firstFolder?.key;
  const openThread = useOpenThread();

  const link = search.five ? null : openNoteOf(search);
  const linkId = link ? noteId(link) : null;
  const editor = useNoteEditor(linkId);
  const held = useHeldNote(link);
  const unknownEnvironment =
    link !== null &&
    environments.isReady &&
    !environments.all.some(({ environmentId }) => environmentId === link.environmentId);
  const missing =
    link !== null &&
    held.note === null &&
    (unknownEnvironment || noteErrorReason(held.failure) === "not_found");
  const open: NoteRef | null =
    link === null || missing
      ? null
      : {
          environmentId: link.environmentId,
          key: editor.draft?.original.key ?? held.note?.key ?? link.key,
        };
  const openId = open === null ? null : noteId(open);

  const main = useRef<HTMLElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const leaving = useRef(false);
  const shown = useRef({ openId, five: search.five });
  const selectedTab = () =>
    page.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
    page.current?.querySelector<HTMLElement>("[data-notes-search]");
  const returnFocus = (now: typeof shown.current) => {
    const before = shown.current;
    shown.current = now;
    leaving.current = false;
    if (now.openId !== null || now.five) return;
    const inPage = (selector: string) => page.current?.querySelector<HTMLElement>(selector);
    if (before.five) {
      (environments.connection === "connected"
        ? inPage("[data-notes-more]")
        : selectedTab()
      )?.focus();
    } else if (before.openId !== null) {
      const row = inPage(`[data-note-row="${CSS.escape(before.openId)}"]`);
      (row ?? selectedTab())?.focus();
    }
  };
  const onShown = useEffectEvent(returnFocus);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus once the ticket is gone, also when the browser's Back closed it
  useEffect(() => onShown({ openId, five: search.five }), [openId, search.five]);

  const openNote = ({ environmentId, key }: NoteRef) =>
    void navigate({
      to: "/notes",
      search: { ...NO_SEARCH, ...listOf(search), environmentId, key },
      replace: link !== null,
      state: {
        noteOpenedFromList: link === null || history.location.state.noteOpenedFromList === true,
      },
    });
  const closeNote = useStableCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    if (history.location.state.noteOpenedFromList) history.back();
    else
      void navigate({
        to: "/notes",
        search: { ...NO_SEARCH, ...listOf(search) },
        replace: true,
      });
  });
  // The list also calls this when a server answers, which can be after he moved on.
  const showList = useStableCallback((next: ListChange) => {
    const { pathname, search: raw } = router.latestLocation;
    if (main.current === null || pathname !== "/notes") return;
    const now = notesSearchFromUrl(raw);
    const nextTab = next.tab ?? now.tab ?? "open";
    const nextBy = next.by ?? now.by ?? defaultAuthor(nextTab);
    const repository = "repository" in next ? next.repository : now.repository;
    if (
      !missing &&
      nextTab === (now.tab ?? "open") &&
      nextBy === (now.by ?? defaultAuthor(nextTab)) &&
      repository === now.repository
    )
      return;
    void navigate({
      to: "/notes",
      search: {
        ...(missing ? NO_SEARCH : now),
        tab: nextTab === "open" ? undefined : nextTab,
        by: nextBy === defaultAuthor(nextTab) ? undefined : nextBy,
        repository,
      },
      replace: true,
    });
  });
  const showFive = (five: true | undefined) =>
    void navigate({
      to: "/notes",
      search: { ...NO_SEARCH, ...listOf(search), five },
      replace: true,
    });

  const [picking, setPicking] = useState<Picking | null>(null);
  const ordered = presentation.sections.flatMap((section) =>
    section.folders
      ? section.folders.flatMap((folder) =>
          isFolderOpen(folder.key) ? folder.notes.map(idOf) : [],
        )
      : section.notes.map(idOf),
  );
  const selection = picking?.linkId === linkId && !search.five ? picking.selection : null;
  if (picking && selection === null) setPicking(null);
  const cancelPicking = () => {
    setPicking(null);
    selectedTab()?.focus();
  };
  useEscape(selection ? cancelPicking : null);
  const listed = new Map(rows.map((note) => [idOf(note), note]));
  const changeSelection = async (edit: (before: NoteSelection) => NoteSelection) => {
    if (picking?.pending || (editor.draft && !(await editor.cancel()))) return;
    setPicking((current) => {
      const selection = edit(current?.selection ?? NO_NOTES_SELECTED);
      return {
        linkId,
        pending: null,
        selection,
        notes: new Map(
          [...selection.ids].flatMap((id) => {
            const note = listed.get(id) ?? current?.notes.get(id);
            return note ? [[id, note]] : [];
          }),
        ),
      };
    });
  };
  const select = (id?: string, range = false) =>
    changeSelection((before) =>
      id === undefined
        ? before
        : range
          ? selectRangeTo(before, id, ordered)
          : toggleNote(before, id),
    );
  const selectFolder = (notes: ReadonlyArray<ListedNote>) =>
    changeSelection((before) => {
      const folder = notes.map(idOf);
      const ids = new Set(before.ids);
      const all = folder.every((id) => ids.has(id));
      for (const id of folder) {
        if (all) ids.delete(id);
        else ids.add(id);
      }
      return { ids, anchor: null };
    });
  const selectedNotes = [...(picking?.notes ?? [])].map(([id, note]) => listed.get(id) ?? note);
  const bar =
    selection && picking ? (
      <NoteSelectionBar
        tab={bulkNoteTab(selectedNotes.map(({ row }) => row))}
        connected={environments.all
          .filter(({ connection }) => connection.phase === "connected")
          .map(({ environmentId }) => environmentId)}
        notes={selectedNotes}
        pending={picking.pending !== null}
        onChange={async (result) => {
          const trigger = document.activeElement;
          const pending = Symbol();
          setPicking({ ...picking, pending });
          const failed = await result;
          if (
            failed.length === 0 &&
            (document.activeElement === document.body || document.activeElement === trigger)
          )
            selectedTab()?.focus();
          setPicking((current) =>
            current?.pending !== pending
              ? current
              : failed.length === 0
                ? null
                : {
                    ...current,
                    pending: null,
                    selection: { ids: new Set(failed), anchor: null },
                    notes: new Map(
                      selectedNotes
                        .filter((note) => failed.includes(idOf(note)))
                        .map((note) => [idOf(note), note]),
                    ),
                  },
          );
        }}
      />
    ) : null;

  const ticket =
    open === null || selection ? null : (
      <TicketPane
        key={linkId}
        target={open}
        held={held}
        editor={editor}
        supportsEditing={
          environments.all.find((env) => env.environmentId === open.environmentId)?.serverConfig
            ?.environment.capabilities.noteEditing === true
        }
        beside={beside}
        afterChoices={view.pickedUpIn(open.environmentId)}
        onRefresh={() => {
          held.refresh();
          view.refresh();
        }}
        onClose={closeNote}
      />
    );

  return (
    <SidebarInset
      ref={main}
      {...workspaceAreaProps("notes", 1)}
      data-page="notes"
      data-note-files-scope
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      {search.five ? (
        <FiveScreen
          environments={environments}
          today={today}
          afterChoicesIn={view.pickedUpIn}
          onDone={() => showFive(undefined)}
        />
      ) : (
        <div ref={page} className="relative flex min-h-0 min-w-0 flex-1 bg-background">
          <div inert={ticket !== null && !beside} className="flex min-h-0 min-w-0 flex-1 flex-col">
            <ListHeader
              reserveNativeControls={isElectron && (ticket === null || !beside)}
              canOpenFive={environments.connection === "connected"}
              onFive={() => showFive(true)}
              count={selection?.ids.size ?? null}
              onCancel={cancelPicking}
              onSelect={rows.length > 0 ? () => select() : null}
              byRepository={byRepository}
              onOrder={setByRepository}
              tab={tab}
              by={by}
              onList={showList}
            />
            <NotesList
              view={view}
              list={list}
              sections={presentation}
              search={{ ...matches, loading: matches.loading || query.trim() !== deferredQuery }}
              labelsOfRepositories={labels}
              query={query}
              onQuery={setQuery}
              byRepository={byRepository}
              repository={search.repository}
              now={now}
              selectedId={selection ? null : openId}
              selection={selection?.ids ?? null}
              onSelect={select}
              onSelectFolder={selectFolder}
              isFolderOpen={isFolderOpen}
              onToggleFolder={(key) =>
                setFolders((current) => new Map(current).set(key, !isFolderOpen(key)))
              }
              onOpenChat={({ environmentId }, threadId) => openThread(environmentId, threadId)}
              bar={bar}
              missing={missing}
              onList={showList}
              onOpen={openNote}
            />
          </div>
          {ticket}
        </div>
      )}
    </SidebarInset>
  );
}

function defaultAuthor(tab: NoteTab): NoteAuthorFilter {
  return tab === "open" ? "yours" : "all";
}

function ListHeader(props: {
  reserveNativeControls: boolean;
  canOpenFive: boolean;
  onFive: () => void;
  onSelect: (() => void) | null;
  onCancel: () => void;
  count: number | null;
  tab: NoteTab;
  by: NoteAuthorFilter;
  byRepository: boolean;
  onOrder: (byRepository: boolean) => void;
  onList: (change: ListChange) => void;
}) {
  const gt = useGT();
  return (
    <WorkspacePageHeader
      electron={isElectron}
      reserveNativeControls={props.reserveNativeControls}
      className="bg-background"
    >
      <div className="mx-auto flex w-full max-w-184 items-center justify-between gap-3 sm:px-3">
        <h1 className="shrink-0 font-medium text-sm">
          <span className={props.count !== null ? "hidden sm:inline" : undefined}>{gt({
            context: "page title, list of notes",
          })`Notes`}</span>
          {props.count !== null && (
            <span className="sm:hidden">
              <SelectedCount count={props.count} />
            </span>
          )}
        </h1>
        <div className="flex min-w-0 items-center gap-2 [-webkit-app-region:no-drag]">
          {props.count !== null ? (
            <Button
              size="sm"
              variant="ghost-muted"
              className="sm:-me-2.5"
              onClick={props.onCancel}
            >{gt`Cancel`}</Button>
          ) : (
            props.onSelect && (
              <Button size="sm" variant="ghost-muted" onClick={props.onSelect}>{gt`Select`}</Button>
            )
          )}
          {props.count === null && (
            <Menu>
              <MenuTrigger
                aria-label={gt`More note actions`}
                render={<Button size="icon-sm" variant="ghost-muted" data-notes-more />}
              >
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem
                  disabled={!props.canOpenFive}
                  onClick={props.onFive}
                >{gt`Review five at a time`}</MenuItem>
                <MenuCheckboxItem
                  closeOnClick
                  checked={props.byRepository}
                  onCheckedChange={props.onOrder}
                >
                  {gt`Group by repository`}
                </MenuCheckboxItem>
                <MenuSeparator />
                {props.tab === "open" ? (
                  <MenuCheckboxItem
                    closeOnClick
                    checked={props.by === "all"}
                    onCheckedChange={(checked) => props.onList({ by: checked ? "all" : "yours" })}
                  >
                    {gt`All open notes`}
                  </MenuCheckboxItem>
                ) : (
                  <MenuRadioGroup
                    value={props.by}
                    onValueChange={(value) => props.onList({ by: value as NoteAuthorFilter })}
                  >
                    <MenuRadioItem closeOnClick value="all">{gt({
                      context: "notes written by anyone",
                    })`All`}</MenuRadioItem>
                    <MenuRadioItem closeOnClick value="yours">{gt({
                      context: "notes written by the person",
                    })`Yours`}</MenuRadioItem>
                    <MenuRadioItem closeOnClick value="agents">{gt`From agents`}</MenuRadioItem>
                  </MenuRadioGroup>
                )}
              </MenuPopup>
            </Menu>
          )}
        </div>
      </div>
    </WorkspacePageHeader>
  );
}

function FiveScreen(props: {
  environments: NotesEnvironments;
  today: string;
  afterChoicesIn: (
    environmentId: EnvironmentId,
  ) => ReadonlyArray<{ readonly key: string; readonly title: string }>;
  onDone: () => void;
}) {
  const { environments, today } = props;
  const navigate = useNavigate();
  const openThread = useOpenThread();
  const actions = useNoteActions();
  const five = useFiveNotes(environments.connected, today);
  const [only] = environments.capable;
  const batch = environments.connection === "connecting" ? ({ status: "loading" } as const) : five;
  // Tickets already on screen stay there when the connection is lost.
  const [hasTickets, setHasTickets] = useState(false);
  if (!hasTickets && batch.status === "ready") setHasTickets(true);
  if (!hasTickets && environments.connection === "disconnected") {
    return <FiveDisconnected onDone={props.onDone} />;
  }
  return (
    <FiveAtATime
      batch={batch}
      // A note can wait only for one in its own environment, and the screen takes one list.
      afterChoices={
        only !== undefined && environments.capable.length === 1 ? props.afterChoicesIn(only) : []
      }
      onStart={({ environmentId, note }, signal) =>
        actions.start({ environmentId, key: note.key }, signal)
      }
      onLater={({ environmentId, note }, signal) =>
        actions.later({ environmentId, key: note.key }, today, signal)
      }
      onClose={({ environmentId, note }, signal) =>
        actions.close({ environmentId, key: note.key }, signal)
      }
      onComesBack={({ environmentId, note }, value, signal) =>
        actions.setComesBack({ environmentId, key: note.key }, value, signal)
      }
      onAnswer={({ environmentId, note }, value, signal) =>
        actions.answer({ environmentId, key: note.key }, value, signal)
      }
      onOpenThread={({ environmentId, note }) => {
        if (note.picked !== null) openThread(environmentId, note.picked.threadId);
      }}
      onOpenSource={({ environmentId }, source, said) =>
        void openNoteSource(environmentId, source, said, navigate)
      }
      onDone={props.onDone}
    />
  );
}

function FiveDisconnected({ onDone }: { onDone: () => void }) {
  const gt = useGT();
  useEscape(onDone);
  useBlocker({
    shouldBlockFn: ({ action, current, next }) => {
      if (action !== "BACK" || current.pathname === next.pathname) return false;
      onDone();
      return true;
    },
    enableBeforeUnload: false,
  });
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
      <NotesDisconnected />
    </section>
  );
}

function useEscape(onEscape: (() => void) | null) {
  const enabled = onEscape !== null;
  const leave = useStableCallback(() => onEscape?.());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a window keydown listener for Escape
  useEffect(
    () =>
      !enabled
        ? undefined
        : registerCommands(
            {},
            {
              observe: (event, consumed) => {
                if (
                  consumed ||
                  event.repeat ||
                  event.isComposing ||
                  event.keyCode === 229 ||
                  event.key !== "Escape"
                )
                  return;
                event.preventDefault();
                leave();
              },
            },
          ),
    [enabled, leave],
  );
}

/** Left alone while he is typing, such as in the add line of the list beside it. */
const focusTitle = (node: HTMLElement | null) => {
  if (document.activeElement?.matches("input, textarea")) return;
  node?.querySelector("h2")?.focus({ preventScroll: true });
};

function TicketPane(props: {
  target: NoteRef;
  held: HeldNote;
  editor: NoteEditor;
  supportsEditing: boolean;
  beside: boolean;
  afterChoices: ReadonlyArray<{ readonly key: string; readonly title: string }>;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const { target, held, beside, onClose } = props;
  const gt = useGT();
  useEscape(held.note === null ? onClose : null);

  let content;
  if (held.note !== null) {
    content = (
      <OpenTicket
        editor={props.editor}
        supportsEditing={props.supportsEditing}
        beside={beside}
        onClose={onClose}
        environmentId={target.environmentId}
        held={{ note: held.note, readAt: held.readAt }}
        afterChoices={props.afterChoices}
        onRefresh={props.onRefresh}
      />
    );
  } else if (held.failure !== null) {
    content = (
      <Empty role="alert">
        <EmptyHeader>
          <EmptyTitle>{gt`Could not load this note`}</EmptyTitle>
          <EmptyDescription className="wrap-anywhere">
            {readableFailure(held.failure, gt`The server did not answer.`)}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button disabled={held.isReading} onClick={props.onRefresh}>{gt`Try again`}</Button>
        </EmptyContent>
      </Empty>
    );
  } else {
    content = (
      <div role="status" aria-label={gt`Loading note`} className="space-y-3 px-4.5 pt-1 sm:px-6">
        <Skeleton className="h-5 w-3/4" />
        <Skeleton className="h-3.5 w-24" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-3.5 w-2/3" />
      </div>
    );
  }

  return (
    <section
      aria-label={gt`Note`}
      className={cn(
        "flex min-h-0 flex-col bg-background",
        beside ? "w-112 shrink-0 border-border border-s" : "absolute inset-0 z-10",
      )}
    >
      {held.note === null ? (
        <>
          <TicketHeader beside={beside} onClose={onClose} />
          <div className="min-h-0 flex-1">{content}</div>
        </>
      ) : (
        content
      )}
    </section>
  );
}

function TicketHeader({
  beside,
  onClose,
  onEdit,
  pending,
}: {
  beside: boolean;
  onClose?: (() => void) | undefined;
  onEdit?: (() => void) | undefined;
  pending?: boolean;
}) {
  const gt = useGT();
  return (
    <WorkspacePageHeader electron={isElectron}>
      {onClose && (
        <div className="ms-auto flex items-center gap-2 [-webkit-app-region:no-drag]">
          {onEdit && (
            <Button
              size="sm"
              variant="secondary"
              disabled={pending}
              onClick={onEdit}
            >{gt`Edit`}</Button>
          )}
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={beside ? gt`Close this ticket` : gt`Back`}
            onClick={onClose}
          >
            {beside ? <XIcon /> : <ArrowLeftIcon />}
          </Button>
        </div>
      )}
    </WorkspacePageHeader>
  );
}

interface Step {
  readonly pending: string | null;
  readonly error: string | null;
  readonly needsProject: boolean;
}

const IDLE: Step = { pending: null, error: null, needsProject: false };

function OpenTicket(props: {
  editor: NoteEditor;
  supportsEditing: boolean;
  beside: boolean;
  onClose: () => void;
  environmentId: EnvironmentId;
  held: { readonly note: Note; readonly readAt: number };
  afterChoices: ReadonlyArray<{ readonly key: string; readonly title: string }>;
  onRefresh: () => void;
}) {
  const { environmentId, held, editor } = props;
  const editPermission = useAtomValue(noteEnvironment.edit.permissionAtom(environmentId));
  const gt = useGT();
  const navigate = useNavigate();
  const openThread = useOpenThread();
  const actions = useNoteActions();
  const canWrite = useAtomValue(noteEnvironment.setStatus.permissionAtom(environmentId));
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [step, setStep] = useState(IDLE);
  const [answer, setAnswer] = useState<{ readonly note: Note; readonly at: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // State is too late to stop a second press in the same frame.
  const busy = useRef(false);

  // What the server just answered, until the note is read again after it.
  const note = answer !== null && answer.at > held.readAt ? answer.note : held.note;
  const read = useAtomValue(noteEnvironment.get({ environmentId, input: { key: note.key } }));
  const canEdit = props.supportsEditing && editPermission && note.status !== "closed";
  const ref: NoteRef = { environmentId, key: note.key };
  const cancel = async () => {
    if (busy.current || !(await editor.cancel())) return;
    setStep(IDLE);
  };
  useEscape(editor.draft ? () => void cancel() : props.onClose);
  const openLink = useOpenLink(
    note.picked === null ? null : scopeThreadRef(environmentId, note.picked.threadId),
  );

  const run = async (name: string, command: (signal: AbortSignal) => Command) => {
    if (busy.current) return;
    busy.current = true;
    setStep({ ...IDLE, pending: name });
    const controller = new AbortController();
    const settled = await settleWithin(() => command(controller.signal), NOTE_ACTION_DEADLINE_MS);
    busy.current = false;
    let failure: unknown;
    if (settled.status === "ok" && settled.value._tag === "Success") {
      const result = settled.value.value;
      if (name !== "start" || result.status === "picked-up") {
        // The buttons change with the status, and focus must not be lost with the pressed one.
        flushSync(() => {
          setStep(IDLE);
          if (name === "edit") editor.finish();
          if (result.key === note.key) setAnswer({ note: result, at: Date.now() });
        });
        if (document.activeElement === document.body) {
          const find = (selector: string) => root.current?.querySelector<HTMLElement>(selector);
          (find("footer button") ?? find("h2"))?.focus();
        }
        return;
      }
      failure = gt`Could not start a thread`;
    } else if (settled.status === "ok" && settled.value._tag === "Failure") {
      failure =
        (name === "edit" || name === "kind") && isAtomCommandOutcomeUnknown(settled.value)
          ? gt`The server did not answer. The note may already be saved.`
          : squashAtomCommandFailure(settled.value);
    } else if (settled.status === "failed") {
      failure = settled.error;
    } else {
      controller.abort();
      failure =
        name === "edit" || name === "kind"
          ? gt`The server did not answer. The note may already be saved.`
          : gt`The server did not answer.`;
      props.onRefresh();
    }
    const detail = readableFailure(failure, gt`Could not save that. Try again.`);
    const error = detail === "This note joined another." ? gt`This note joined another.` : detail;
    if (root.current === null) toastManager.add({ type: "error", title: error });
    else setStep({ ...IDLE, error, needsProject: noteErrorReason(failure) === "start_failed" });
  };
  const start = (projectId?: ProjectId) =>
    void run("start", (signal) => actions.start(ref, signal, projectId));

  const openBuilt = async (url: string) => {
    const thread = parseThreadLinkHref(url);
    if (thread !== null) return openThread(thread.environmentId ?? environmentId, thread.threadId);
    if (!/^https?:\/\//i.test(url)) throw null;
    await openLink(url);
  };

  return (
    <>
      <TicketHeader
        beside={props.beside}
        pending={step.pending !== null}
        onClose={editor.draft ? undefined : props.onClose}
        onEdit={
          canEdit && !editor.draft
            ? () => {
                setStep(IDLE);
                editor.begin(note);
              }
            : undefined
        }
      />
      <div ref={root} className="min-h-0 flex-1">
        {editor.draft ? (
          <NoteEditForm
            editor={editor}
            environmentId={environmentId}
            pending={step.pending !== null}
            error={step.error}
            attachments={Option.getOrElse(AsyncResult.value(read), () => note).attachments}
            onCancel={() => void cancel()}
            onSave={(input) =>
              void run("edit", (signal) => actions.edit(environmentId, input, signal))
            }
          />
        ) : (
          <div ref={focusTitle} className="h-full">
            <NoteTicket
              note={note}
              environmentId={environmentId}
              pending={step.pending}
              error={step.error}
              readOnly={!canWrite}
              afterChoices={props.afterChoices}
              errorAction={
                step.needsProject && projects.length > 0 ? (
                  <Menu>
                    <MenuTrigger render={<Button size="xs" variant="outline" />}>
                      {gt`Choose a project`}
                    </MenuTrigger>
                    <MenuPopup align="end">
                      {projects.map((project) => (
                        <MenuItem key={project.id} onClick={() => start(project.id)}>
                          {project.title}
                        </MenuItem>
                      ))}
                    </MenuPopup>
                  </Menu>
                ) : null
              }
              actions={{
                ...(canEdit
                  ? {
                      setKind: (kind) =>
                        void run("kind", (signal) =>
                          actions.edit(environmentId, { key: note.key, kind }, signal),
                        ),
                    }
                  : {}),
                start: () => start(),
                stop: () => void run("stop", (signal) => actions.stop(ref, signal)),
                close: () => void run("close", (signal) => actions.close(ref, signal)),
                reopen: () => void run("reopen", (signal) => actions.reopen(ref, signal)),
                setComesBack: (value) =>
                  void run("comesBack", (signal) => actions.setComesBack(ref, value, signal)),
                answer: (value) =>
                  void run(`answer:${value.answer}`, (signal) =>
                    actions.answer(ref, value, signal),
                  ),
                openThread: () => {
                  if (note.picked !== null) openThread(environmentId, note.picked.threadId);
                },
                openBuilt: () => {
                  if (note.built === null) return;
                  openBuilt(note.built.url).catch((failure: unknown) =>
                    toastManager.add({
                      type: "error",
                      title: gt`Could not open the link`,
                      description: readableFailure(failure, "") || undefined,
                    }),
                  );
                },
                openSource: (source: NoteSource, said: string) =>
                  void openNoteSource(environmentId, source, said, navigate),
              }}
            />
          </div>
        )}
      </div>
    </>
  );
}
