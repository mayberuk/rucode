import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextId } from "@t3tools/contracts/composerContext";
import { useGT, useLocale, plural, part } from "gt-react";
import { useRef, useState, type ReactElement } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { noteContextId, type NoteChipRef } from "~/lib/noteContext";
import { useEnvironmentMachines, useEnvironments } from "~/state/environments";
import { useIssueList } from "~/state/issues";
import { useFailedIssueLists } from "~/state/notes";

import { EnvironmentMachineIcon } from "../../EnvironmentMachineIcon";
import { openNoteCapture } from "../../issue/NoteCaptureDialog";
import { NOTES_TRACKER } from "../../issue/noteCapture.logic";
import { noteChipRefFromEntry } from "../../issue/noteSelection.logic";
import { NoteTitleText } from "../../issue/NoteTitleText";
import { CheckboxMark } from "../../ui/checkbox";
import {
  Command,
  CommandFooter,
  CommandFooterAction,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
} from "../../ui/command";
import { Kbd } from "../../ui/kbd";
import { ComposerBanner } from "../ComposerBanner";
import { notePickerAttachCount, notePickerSections, togglePickerNote } from "./notePicker.logic";

interface NotePickerProps {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  onAttach: (notes: ReadonlyArray<NoteChipRef>) => void;
  onClose: () => void;
}

export function NotePicker(props: NotePickerProps): ReactElement {
  return (
    <ProjectNotePicker key={JSON.stringify([props.environmentId, props.projectId])} {...props} />
  );
}

function ProjectNotePicker({ environmentId, projectId, onAttach, onClose }: NotePickerProps) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const now = new Date(`${nowMinute}:00Z`);
  const environments = useEnvironments().environments;
  const machines = useEnvironmentMachines();
  const locale = useLocale();
  const others = environments.filter((machine) => machine.environmentId !== environmentId);
  const searchable = others.filter(
    (machine) =>
      machine.connection.phase === "connected" &&
      machine.serverConfig?.environment.capabilities.issues === true,
  );
  const input = { state: "open", host: NOTES_TRACKER, sort: "created", limit: 200 } as const;
  // Two lists: one merged list could not show this machine's rows while another is silent.
  const list = useIssueList([{ environmentId, input: { ...input, projectId } }]);
  const otherTargets = searchable.map((machine) => ({
    environmentId: machine.environmentId,
    input,
  }));
  const otherList = useIssueList(otherTargets);
  const failed = useFailedIssueLists(otherTargets);
  const [query, setQuery] = useState("");
  const [highlightedId, setHighlightedId] = useState<ComposerContextId>();
  const [selection, setSelection] = useState<ReadonlyMap<string, NoteChipRef>>(() => new Map());
  const searchRef = useRef<HTMLInputElement>(null);
  const closed = useRef(false);

  const folderError = list.answers[0]?.[1].errors[0]?.message;
  const error = list.isPending ? null : (list.error ?? folderError ?? null);
  // A saved list is from an earlier visit, so that machine has not answered this time.
  const otherAnswers = otherList.answers.filter(([, answer]) => !("saved" in answer));
  const threadAnswers = list.isPending || error !== null ? [] : list.answers;
  const rows = [...threadAnswers, ...otherAnswers].flatMap(([answeredBy, answer]) =>
    answer.entries.flatMap((entry) => {
      if (entry.state.category !== "open") return [];
      // Project ids are per machine, so only this machine's list is narrowed to the project.
      if (answeredBy === environmentId && entry.projectId !== projectId) return [];
      const note = noteChipRefFromEntry({ ...entry, environmentId: answeredBy });
      return note === null ? [] : [{ ...entry, note, id: noteContextId(note) }];
    }),
  );

  // A connected machine whose config has not arrived yet may still turn out to take notes.
  const stillConnecting = ({ connection, serverConfig }: (typeof others)[number]) =>
    connection.phase === "connecting" ||
    (connection.phase === "connected" && serverConfig === null);
  const searching = otherList.isPending || others.some(stillConnecting);
  const answers = new Map(otherAnswers);
  const notSearched = others.filter((machine) => {
    if (stillConnecting(machine)) return false;
    if (!searchable.includes(machine) || failed.includes(machine.environmentId)) return true;
    const answer = answers.get(machine.environmentId);
    return answer === undefined ? !otherList.isPending : answer.errors.length > 0;
  });

  const pending = list.isPending || searching;
  const loading = pending && rows.length === 0 && error === null;
  const sections = notePickerSections(rows, { query, now });
  // A bare "Today" under a named one reads as the same heading twice.
  const namedToday = sections.some((section) => section.repository !== null);
  const visibleIds = sections.flatMap((section) => section.rows.map((row) => row.id));
  const available = new Map(rows.map((row) => [row.id, row.note]));
  const activeId =
    highlightedId !== undefined && visibleIds.includes(highlightedId)
      ? highlightedId
      : visibleIds[0];
  const highlighted = activeId === undefined ? undefined : available.get(activeId);
  const selected = [...selection.values()];
  const count = notePickerAttachCount(selected, highlighted);

  const toggle = (id: ComposerContextId) => {
    const note = available.get(id);
    if (note !== undefined) setSelection((current) => togglePickerNote(current, id, note));
  };
  const close = (notes?: ReadonlyArray<NoteChipRef>) => {
    if (closed.current) return;
    closed.current = true;
    if (notes !== undefined) onAttach(notes);
    onClose();
  };
  const attach = () => {
    if (selected.length > 0) close(selected);
    else if (highlighted !== undefined) close([highlighted]);
  };

  const placeholder = gt`Search notes`;
  return (
    <Command
      mode="none"
      value={query}
      onValueChange={setQuery}
      items={visibleIds}
      onItemHighlighted={(value) => setHighlightedId(visibleIds.find((id) => id === value))}
    >
      <ComposerBanner.Surface
        className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap) **:data-[slot=command-item]:rounded-lg"
        data-composer-command-drawer="true"
        onKeyDownCapture={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          close();
        }}
      >
        <CommandInput
          ref={searchRef}
          placeholder={placeholder}
          aria-label={placeholder}
          onKeyDownCapture={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) attach();
            } else if (event.key === "Tab" && !event.shiftKey && activeId !== undefined) {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) toggle(activeId);
            }
          }}
        />
        <CommandList
          aria-label={gt`Notes`}
          aria-busy={list.isPending}
          aria-multiselectable
          scrollAreaClassName="min-h-0 max-h-96"
        >
          {sections.map(({ kind, repository, rows }) => (
            <CommandGroup key={repository ?? kind}>
              <CommandGroupLabel>
                {kind === "earlier"
                  ? gt({ context: "day header in the note picker" })`Earlier`
                  : repository === null && !namedToday
                    ? gt({ context: "day header in the notes list" })`Today`
                    : gt`Today · ${{ repository: repository ?? gt`No project` }}`}
              </CommandGroupLabel>
              {rows.map((row) => {
                const checked = selection.has(row.id);
                const imageCount = row.attachmentCount ?? 0;
                const machine = others.find(
                  (candidate) => candidate.environmentId === row.note.environmentId,
                );
                return (
                  <CommandItem
                    key={row.id}
                    value={row.id}
                    active={activeId === row.id}
                    aria-selected={checked}
                    onClick={(event) => {
                      event.preventBaseUIHandler();
                      toggle(row.id);
                    }}
                  >
                    <CheckboxMark checked={checked} variant="contrast" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="line-clamp-2 wrap-break-word font-sans text-xs font-medium sm:line-clamp-1 in-data-active:*:text-accent-foreground">
                        <NoteTitleText title={row.title} noteKey={row.key} />
                      </span>
                      <span className="truncate text-secondary-label text-xs in-data-active:text-accent-foreground">
                        {imageCount > 0 ? (
                          <>
                            {gt`${plural({ count: imageCount }, { one: part`${{ count: imageCount }} image`, other: part`${{ count: imageCount }} images` })}`}
                            {" · "}
                          </>
                        ) : null}
                        {row.state.name}
                        {machine ? (
                          <>
                            {" · "}
                            <EnvironmentMachineIcon
                              kind={machines.get(machine.environmentId) ?? "server"}
                              aria-hidden
                              className="me-1 inline size-3 align-[-0.125em]"
                            />
                            {machine.label}
                          </>
                        ) : null}
                      </span>
                    </span>
                  </CommandItem>
                );
              })}
            </CommandGroup>
          ))}
        </CommandList>
        {(error !== null || sections.length === 0 || searching || notSearched.length > 0) && (
          <div className="flex flex-col gap-2 px-5 py-3 text-secondary-label text-xs empty:hidden">
            {error !== null && (
              <div className="flex items-center justify-between gap-2">
                <p role="alert" className="min-w-0 wrap-anywhere">
                  {error}
                </p>
                <CommandFooterAction
                  type="button"
                  onClick={() => {
                    searchRef.current?.focus();
                    if (list.error === null) list.refresh();
                    else list.retry();
                  }}
                >
                  {gt`Retry`}
                </CommandFooterAction>
              </div>
            )}
            {loading && <p role="status">{gt`Loading notes`}</p>}
            {!pending && error === null && rows.length === 0 && (
              <div className="flex items-center justify-between gap-2">
                <p role="status">{gt`No open notes`}</p>
                <CommandFooterAction
                  type="button"
                  onClick={() => {
                    close();
                    openNoteCapture();
                  }}
                >
                  {gt`New note`}
                </CommandFooterAction>
              </div>
            )}
            {!pending && rows.length > 0 && sections.length === 0 && (
              <p role="status">{gt`No notes match`}</p>
            )}
            {searching && !loading && <p role="status">{gt`Searching your other machines`}</p>}
            {notSearched.length > 0 && (
              <div className="flex items-center justify-between gap-2">
                <p role="status" className="min-w-0 wrap-anywhere">
                  {gt`Not searched: ${{
                    machines: new Intl.ListFormat(locale, { style: "short", type: "unit" }).format(
                      notSearched.map((machine) => machine.label),
                    ),
                  }}`}
                </p>
                {otherList.error !== null && (
                  <CommandFooterAction
                    type="button"
                    onClick={() => {
                      searchRef.current?.focus();
                      otherList.retry();
                    }}
                  >
                    {gt`Retry`}
                  </CommandFooterAction>
                )}
              </div>
            )}
          </div>
        )}
        <CommandFooter>
          <span className="flex items-center gap-3 text-secondary-label text-xs max-sm:hidden">
            <span className="inline-flex items-center gap-1.5">
              <Kbd aria-hidden>Tab</Kbd>
              {gt`Select`}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Kbd aria-hidden>↑↓</Kbd>
              {gt`Move`}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Kbd aria-hidden>Esc</Kbd>
              {gt`Close`}
            </span>
          </span>
          <CommandFooterAction
            type="button"
            aria-keyshortcuts="Enter"
            className="ms-auto"
            disabled={count === 0}
            onClick={attach}
          >
            {count === 0
              ? gt`Attach`
              : gt`Attach ${plural({ count }, { one: part`${{ count }} note`, other: part`${{ count }} notes` })}`}
            <Kbd aria-hidden>↵</Kbd>
          </CommandFooterAction>
        </CommandFooter>
      </ComposerBanner.Surface>
    </Command>
  );
}
