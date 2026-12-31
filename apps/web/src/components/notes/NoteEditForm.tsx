import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { NOTE_TITLE_MAX_LENGTH, type Note, type NoteEditInput } from "@t3tools/contracts/note";
import { useBlocker } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";
import { NOTE_BODY_MAX } from "~/components/issue/noteCapture.logic";
import { useKeyboardInset } from "~/components/settings/accountPools/details/Controls";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { isConfirmDialogActive, requestConfirmDialog } from "~/confirmDialog";
import { NoteAttachments } from "./NoteAttachments";
import { NoteHistory, useNoteDate } from "./NoteTicket";
import { notesSearchFromUrl, openNoteOf } from "./notesSearch.logic";
import { noteId } from "./useNotes";

interface Draft {
  readonly linkId: string;
  readonly original: Note;
  readonly title: string;
  readonly said: string;
}

export function useNoteEditor(linkId: string | null) {
  const gt = useGT();
  const [draft, setDraft] = useState<Draft | null>(null);
  if (draft && draft.linkId !== linkId) setDraft(null);
  const titleChanged = draft !== null && draft.title.trim() !== draft.original.title;
  const wordsChanged = draft !== null && draft.said !== draft.original.said;
  const dirty = titleChanged || wordsChanged;
  const mayDiscard = async () =>
    !dirty ||
    (!isConfirmDialogActive() &&
      (await requestConfirmDialog(gt`Discard changes to this note?`, {
        variant: "destructive",
        confirmLabel: gt`Discard`,
        initialFocus: "cancel",
      })) === true);
  useBlocker({
    disabled: !dirty,
    shouldBlockFn: async ({ next }) => {
      const search = notesSearchFromUrl({ ...next.search });
      const target = openNoteOf(search);
      if (next.pathname === "/notes" && !search.five && target && noteId(target) === linkId)
        return false;
      return !(await mayDiscard());
    },
    enableBeforeUnload: dirty,
  });
  const finish = () =>
    setDraft((current) => (current?.original === draft?.original ? null : current));
  const cancel = async () => {
    if (!(await mayDiscard())) return false;
    finish();
    return true;
  };
  const input: NoteEditInput | null =
    !draft || !dirty
      ? null
      : {
          key: draft.original.key,
          ...(titleChanged ? { title: draft.title.trim() } : {}),
          ...(wordsChanged ? { said: draft.said } : {}),
        };
  return {
    draft,
    input,
    finish,
    cancel,
    begin: (note: Note) => {
      if (linkId) setDraft({ linkId, original: note, title: note.title, said: note.said });
    },
    change: (fields: Partial<Pick<Draft, "title" | "said">>) => {
      if (draft) setDraft({ ...draft, ...fields });
    },
  };
}

export type NoteEditor = ReturnType<typeof useNoteEditor>;

export function NoteEditForm(props: {
  editor: NoteEditor;
  environmentId: EnvironmentId;
  pending: boolean;
  error: string | null;
  /** The note's files as last read; adding or removing one saves at once, during the edit too. */
  attachments: Note["attachments"];
  onSave: (input: NoteEditInput) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const formatDate = useNoteDate();
  const inset = useKeyboardInset();
  const form = useRef<HTMLFormElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the keyboard shrinks the visible area after the browser has focused the field
  useLayoutEffect(() => {
    if (inset > 0)
      form.current?.querySelector("textarea:focus")?.scrollIntoView({ block: "nearest" });
  }, [inset]);
  const { draft, input, change } = props.editor;
  if (!draft) return null;
  const { original } = draft;
  const canSave =
    input &&
    !props.pending &&
    draft.title.trim() &&
    (draft.said.trim() || props.attachments.length > 0);
  const save = () => {
    if (canSave) props.onSave(input);
  };
  return (
    <form
      ref={form}
      data-note-files-scope
      data-note-files-fields
      className="flex h-full min-h-0 flex-col text-foreground"
      style={{ paddingBottom: inset }}
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      onKeyDown={(event) => {
        if (
          event.key === "Enter" &&
          (event.metaKey || event.ctrlKey) &&
          !event.nativeEvent.isComposing &&
          event.keyCode !== 229
        ) {
          event.preventDefault();
          if (!event.repeat) save();
        }
      }}
    >
      <div className="min-h-0 flex-1 overflow-y-auto scroll-py-3 px-4.5 pt-1 pb-7 wrap-anywhere sm:px-6">
        <Textarea
          variant="heading"
          aria-label={gt`Title`}
          rows={1}
          maxLength={NOTE_TITLE_MAX_LENGTH}
          readOnly={props.pending}
          value={draft.title}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229)
              event.preventDefault();
          }}
          onChange={(event) =>
            change({ title: event.currentTarget.value.replace(/\r\n?|\n/g, " ") })
          }
        />
        <label className="mt-6 block">
          <span className="mb-2 block font-medium text-muted-foreground text-xs">
            {original.source?.by === "agent" ? gt`An agent said` : gt`You said`}
          </span>
          <Textarea
            variant="editor"
            autoFocus
            rows={3}
            maxLength={NOTE_BODY_MAX}
            readOnly={props.pending}
            value={draft.said}
            onChange={(event) => change({ said: event.currentTarget.value })}
          />
        </label>
        <div className="mt-2 empty:hidden">
          <NoteAttachments note={original} environmentId={props.environmentId} />
        </div>
        <div className="mt-2 text-muted-foreground text-xs">
          {formatDate(original.source?.at ?? original.created)}
        </div>
        <div className="mt-6 flex flex-col gap-4.5 border-border border-t pt-5.5 text-sm">
          <p className="text-muted-foreground">{gt`Change your words and the agent writes the rest again.`}</p>
          <NoteHistory note={original} />
        </div>
      </div>
      <footer className="shrink-0 border-border border-t pb-safe">
        <div className="flex flex-col gap-2 px-4.5 pt-3 pb-5 sm:px-6">
          {props.error && (
            <Alert role="alert" variant="error" size="compact">
              <AlertDescription>{props.error}</AlertDescription>
            </Alert>
          )}
          <div className="flex gap-2">
            <Button
              type="submit"
              size="lg"
              className="flex-[1.4]"
              disabled={!canSave}
            >{gt`Save`}</Button>
            <Button
              type="button"
              size="lg"
              variant="secondary"
              className="flex-1"
              disabled={props.pending}
              onClick={props.onCancel}
            >{gt`Cancel`}</Button>
          </div>
        </div>
      </footer>
    </form>
  );
}
