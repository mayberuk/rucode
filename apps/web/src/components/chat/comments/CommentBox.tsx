import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { withAssistantCitationComment } from "@t3tools/shared/assistantCitations";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { assistantCitationHighlights } from "~/lib/assistantCitationHighlights";
import {
  findAssistantCitationSourceAnchor,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { useOwnerWindow } from "~/lib/ownerWindow";

import { Popover, PopoverPopup } from "../../ui/popover";
import {
  AssistantCitationCommentEditor,
  type AssistantCitationCommentEditorHandle,
} from "../AssistantCitationCommentEditor";
import { assistantCitationCommentChanged } from "../assistantCitationCommentDismissal";
import { observeAssistantCitationCommentSource } from "../AssistantCitationSource";
import { composerFloatingLayerProps } from "../composerEventScope";
import { useHeldCommentsStore } from "./heldCommentsStore";

export function HeldCommentHighlights({ threadKey }: { threadKey: string }) {
  const comments = useHeldCommentsStore((state) => state.byThread[threadKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paints the held passages with the browser's Highlight API
  useEffect(() => {
    const release = comments?.map(({ citation }) => assistantCitationHighlights.retain(citation));
    return () => release?.forEach((dispose) => dispose());
  }, [comments]);
  return null;
}

export function CommentBox({
  threadKey,
  citation,
  sourceAnchor,
  heldId,
  onClose,
  onSend,
}: {
  threadKey: string;
  citation: AssistantCitation;
  sourceAnchor?: AssistantCitationSourceAnchor | undefined;
  heldId?: string | undefined;
  onClose: () => void;
  onSend?: (() => void) | undefined;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const held = useHeldCommentsStore((state) =>
    heldId === undefined ? undefined : state.byThread[threadKey]?.find(({ id }) => id === heldId),
  );
  const initialCitation = held?.citation ?? citation;
  const [source] = useState(
    () => sourceAnchor ?? findAssistantCitationSourceAnchor(view.document, initialCitation),
  );
  const [sourceUnavailable, setSourceUnavailable] = useState(false);
  const [open, setOpen] = useState(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const editorRef = useRef<AssistantCitationCommentEditorHandle>(null);
  const draft = useRef<string | null>(null);
  const closing = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the passage painted and detects when the virtualizer removes its anchor
  useEffect(() => {
    if (!source || !open) return;
    return observeAssistantCitationCommentSource({
      anchor: source,
      citation: initialCitation,
      onUnavailable: () => setSourceUnavailable(true),
    });
  }, [initialCitation, open, source]);

  const close = () => {
    closing.current = true;
    setOpen(false);
  };
  const save = (comment: string) => {
    if (closing.current || (heldId !== undefined && !held)) return false;
    close();
    const store = useHeldCommentsStore.getState();
    if (heldId === undefined) {
      store.add(threadKey, withAssistantCitationComment(citation, comment));
    } else {
      store.update(threadKey, heldId, comment);
    }
    return true;
  };
  const remove = () => {
    if (!held) return;
    useHeldCommentsStore.getState().remove(threadKey, held.id);
    close();
  };
  // A comment quotes reply text; only a sandboxed frame's quote has no Range.
  const textRange = source && !("frame" in source.range) ? source.range : null;
  const anchor =
    source && textRange && !sourceUnavailable
      ? {
          contextElement: source.source,
          getBoundingClientRect: () => {
            const rects = textRange.getClientRects();
            const last = rects.item(rects.length - 1) ?? textRange.getBoundingClientRect();
            const first = rects.item(0) ?? last;
            const bounds = source.source.getBoundingClientRect();
            const left = Math.min(Math.max(first.left, bounds.left), bounds.right);
            const right = Math.max(Math.min(last.right, bounds.right), left);
            return new DOMRect(left, last.top, right - left, last.height);
          },
        }
      : source?.viewport;

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        const keepOpen =
          details.reason === "escape-key"
            ? editorRef.current?.confirmDiscard()
            : draft.current !== null &&
              assistantCitationCommentChanged(draft.current, initialCitation.comment);
        if (keepOpen) details.cancel();
        else close();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClose();
      }}
    >
      <PopoverPopup
        {...composerFloatingLayerProps}
        anchor={anchor}
        side={sourceUnavailable ? "top" : "bottom"}
        sideOffset={8}
        align="start"
        initialFocus={() => {
          const input = inputRef.current;
          if (!input) return true;
          input.focus({ preventScroll: true });
          input.setSelectionRange(input.value.length, input.value.length);
          return false;
        }}
        aria-label={heldId === undefined ? gt`New comment` : gt`Edit comment`}
        padding="compact"
        className="w-90 max-w-[calc(100vw-2rem)]"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <AssistantCitationCommentEditor
          citation={initialCitation}
          inputRef={inputRef}
          editorRef={editorRef}
          heldComment={held ? { onRemove: remove } : {}}
          onDraftChange={(comment) => {
            draft.current = comment;
          }}
          onSubmit={save}
          onSubmitAndSend={(comment) => {
            if (!save(comment)) return false;
            onSend?.();
            return true;
          }}
          onCancel={close}
        />
      </PopoverPopup>
    </Popover>
  );
}
