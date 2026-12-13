import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH, type AssistantCitation } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { Trash2Icon } from "lucide-react";
import {
  use,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { textDirection } from "~/textDirection";

import { ComposerContextActionsContext } from "../composerContextActions";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import {
  assistantCitationCommentChanged,
  resolveAssistantCitationCommentDismissal,
} from "./assistantCitationCommentDismissal";

/** Lets the popover settle the editor's draft when the popover itself is dismissed. */
export type AssistantCitationCommentEditorHandle = {
  /** False when nothing is being dictated; otherwise `settle` gets the comment once it is transcribed. */
  finish: (settle: (comment: string) => void) => boolean;
  /** True when the comment has unsaved changes, after asking whether to discard them. */
  confirmDiscard: () => boolean;
};

export function AssistantCitationCommentEditor({
  citation,
  inputRef,
  onSubmit,
  onSubmitAndSend,
  onCancel,
  onDraftChange,
  onVoiceSetupOpenChange,
  editorRef,
  heldComment,
}: {
  citation: AssistantCitation;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  onSubmit: (comment: string) => boolean;
  onSubmitAndSend?: (comment: string) => boolean;
  onCancel: () => void;
  onDraftChange?: (comment: string) => void;
  onVoiceSetupOpenChange?: (open: boolean) => void;
  editorRef?: Ref<AssistantCitationCommentEditorHandle>;
  heldComment?: { onRemove?: () => void };
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const hintId = useId();
  const [comment, setComment] = useState(citation.comment ?? "");
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const localInputRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = inputRef ?? localInputRef;
  const { environmentId, projectId } = use(ComposerContextActionsContext);
  const updateComment = (text: string) => {
    setComment(text);
    onDraftChange?.(text);
  };
  const speech = useTextFieldSpeech({
    environmentId: environmentId ?? citation.environmentId,
    projectId,
    ownerKey: JSON.stringify([
      "citation",
      environmentId,
      citation.threadId,
      citation.messageId,
      citation.start,
      citation.end,
    ]),
    text: comment,
    textareaRef,
    onTextChange: updateComment,
  });
  const setupOpen = speech.setup.open;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the citation popover open while the voice setup dialog owns focus
  useEffect(() => {
    onVoiceSetupOpenChange?.(setupOpen);
    return () => onVoiceSetupOpenChange?.(false);
  }, [onVoiceSetupOpenChange, setupOpen]);
  const confirmDiscard = () => {
    if (heldComment) {
      const dismissal = resolveAssistantCitationCommentDismissal({
        reason: "escape-key",
        draft: comment,
        savedComment: citation.comment,
        escapeConfirmation: confirmingDiscard ? "armed" : "unarmed",
      });
      if (dismissal.kind !== "confirm-discard") return false;
      setConfirmingDiscard(true);
      return true;
    }
    if (!assistantCitationCommentChanged(comment, citation.comment)) return false;
    flushSync(() => setConfirmingDiscard(true));
    keepEditingRef.current?.focus();
    return true;
  };
  const cancel = () => {
    if (!confirmDiscard()) onCancel();
  };
  // The textarea keeps its caret and selection while blurred, so focusing it resumes exactly there.
  const keepEditing = () => {
    flushSync(() => setConfirmingDiscard(false));
    textareaRef.current?.focus();
  };
  useImperativeHandle(editorRef, () => ({
    finish: (settle) => {
      if (!speech.blocksSubmission || speech.preparing) return false;
      speech.submitAfterDictation(settle);
      return true;
    },
    confirmDiscard,
  }));
  const commentTooLong = comment.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH;
  const commentEmpty = heldComment !== undefined && !comment.trim();
  const submit = (save = onSubmit) => {
    speech.submitAfterDictation((text) => {
      if (text.length <= ASSISTANT_CITATION_MAX_COMMENT_LENGTH && (!heldComment || text.trim())) {
        save(text);
      }
    });
  };
  const starters =
    heldComment && !comment
      ? [
          { label: gt`Agree`, text: gt`Agree. ` },
          { label: gt`Disagree`, text: gt`Disagree: ` },
          { label: gt`Why?`, text: gt`Why? ` },
          { label: gt`Change this`, text: gt`Change this: ` },
        ]
      : [];
  const enterKey = <Kbd>Enter</Kbd>;
  const shiftKey = <Kbd>Shift</Kbd>;
  const escapeKey = <Kbd>Esc</Kbd>;

  return (
    <div
      data-citation-comment-editor="true"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          if (heldComment && event.repeat) return;
          if (confirmingDiscard && !heldComment) keepEditing();
          else if (speech.state.phase !== "idle") speech.cancel();
          else cancel();
        }
      }}
    >
      <textarea
        ref={textareaRef}
        readOnly={speech.freezesEditor}
        aria-label={gt`Comment on selected text`}
        aria-describedby={heldComment ? hintId : undefined}
        aria-description={
          heldComment
            ? undefined
            : gt`Enter to save the citation comment; Command/Ctrl+Enter to save and send; Shift+Enter for a new line.`
        }
        aria-invalid={commentTooLong || undefined}
        placeholder={heldComment ? gt`Comment on this passage` : gt`Add an optional comment...`}
        rows={2}
        dir={textDirection(comment)}
        className="field-sizing-content block max-h-40 min-h-16 w-full resize-none bg-transparent px-1 py-1.5 text-base outline-none placeholder:text-muted-foreground sm:text-sm"
        value={comment}
        // Only user input ends the question; dictation focuses the field programmatically when it lands.
        onChange={(event) => {
          setConfirmingDiscard(false);
          updateComment(event.currentTarget.value);
        }}
        onPointerDown={heldComment ? undefined : () => flushSync(() => setConfirmingDiscard(false))}
        // Late dictation refocuses the field; keep the question in control so Enter cannot save it.
        onFocus={() => {
          if (confirmingDiscard && !heldComment) keepEditingRef.current?.focus();
        }}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.altKey &&
            !event.nativeEvent.isComposing &&
            event.keyCode !== 229
          ) {
            event.preventDefault();
            if (event.metaKey || event.ctrlKey) {
              submit(onSubmitAndSend);
            } else {
              submit();
            }
          }
        }}
      />
      {commentTooLong ? (
        <p role="status" className="pt-1 text-xs text-destructive">
          <T>
            Comments can contain up to{" "}
            <Var>{ASSISTANT_CITATION_MAX_COMMENT_LENGTH.toLocaleString(locale)}</Var> characters.
          </T>
        </p>
      ) : null}
      {heldComment ? (
        <>
          {starters.length > 0 ? (
            <div
              role="group"
              aria-label={gt`Quick starters`}
              className="mb-2 flex flex-wrap gap-1.5"
            >
              {starters.map(({ label, text }) => (
                <Button
                  key={label}
                  size="xs-pill"
                  variant="outline"
                  onClick={() => {
                    setConfirmingDiscard(false);
                    flushSync(() => updateComment(text));
                    const textarea = textareaRef.current;
                    textarea?.focus();
                    textarea?.setSelectionRange(text.length, text.length);
                  }}
                >
                  {label}
                </Button>
              ))}
            </div>
          ) : null}
          <div className="mt-1 flex flex-wrap items-center justify-end gap-x-2 gap-y-1 border-t border-border pt-2">
            {confirmingDiscard ? (
              <span id={hintId} role="status" className="me-auto text-xs">
                <T>
                  <Var>{escapeKey}</Var> again to discard this comment
                </T>
              </span>
            ) : (
              <span id={hintId} className="me-auto text-xs text-muted-foreground">
                {heldComment.onRemove ? (
                  <T>
                    <Var>{enterKey}</Var> save · <Var>{shiftKey}</Var> <Var>{enterKey}</Var> new
                    line · <Var>{escapeKey}</Var> cancel
                  </T>
                ) : (
                  <T>
                    <Var>{enterKey}</Var> add · <Var>{shiftKey}</Var> <Var>{enterKey}</Var> new line
                    · <Var>{escapeKey}</Var> cancel
                  </T>
                )}
              </span>
            )}
            {heldComment.onRemove ? (
              <Button size="xs" variant="ghost-destructive" onClick={heldComment.onRemove}>
                <Trash2Icon aria-hidden="true" />
                {gt`Remove`}
              </Button>
            ) : null}
            <Button size="xs" disabled={commentEmpty || commentTooLong} onClick={() => submit()}>
              {heldComment.onRemove
                ? gt({ context: "verb, saves the comment" })`Save`
                : gt({ context: "verb, adds a comment" })`Add`}
            </Button>
          </div>
        </>
      ) : (
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          {confirmingDiscard ? (
            <p role="status" className="me-auto text-xs text-muted-foreground">
              <T>Discard your comment?</T>
            </p>
          ) : null}
          <TextFieldSpeechControls speech={speech} />
          {/* Wrap as a pair so the recording pill never pushes Save alone onto a new row under Cancel. */}
          {confirmingDiscard ? (
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="destructive-outline" size="xs" onClick={onCancel}>
                <T>Discard</T>
              </Button>
              <Button ref={keepEditingRef} size="xs" onClick={keepEditing}>
                <T>Keep editing</T>
              </Button>
            </div>
          ) : (
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="xs"
                // Escape cancels; keep Tab from the comment on Save so Enter cannot discard a new citation.
                tabIndex={-1}
                onPointerDown={(event) => event.preventDefault()}
                onClick={cancel}
              >
                <T>Cancel</T>
              </Button>
              <Button
                size="xs"
                disabled={speech.preparing || (commentTooLong && !speech.blocksSubmission)}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => submit()}
              >
                {commentTooLong
                  ? gt`Shorten comment`
                  : gt({ context: "verb, saves the comment" })`Save`}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
