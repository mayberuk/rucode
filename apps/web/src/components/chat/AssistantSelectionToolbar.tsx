import { useAtomValue } from "@effect/atom-react";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type MouseEvent,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import {
  captureAssistantTextSelection,
  withCiteClick,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { isEditableFocused } from "~/lib/editableFocus";
import {
  intersectSelectionRects,
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  selectionClipRects,
} from "~/lib/selectionActions";
import { useOwnerWindow, isElementOfAnyWindow } from "~/lib/ownerWindow";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { AssistantSelectionMenu } from "./AssistantSelectionMenu";
import { usePortalContainer } from "../ui/portal-container";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { MessageSquareTextIcon, MessagesSquareIcon, Volume2Icon } from "lucide-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { Kbd } from "../ui/kbd";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useGT } from "gt-react";
import { Button } from "../ui/button";

export interface AssistantCommentSelection {
  citation: AssistantCitation;
  sourceAnchor: AssistantCitationSourceAnchor;
}

type ToolbarSelection = {
  passage: AssistantCommentSelection | null;
  placement: Pick<
    Parameters<typeof resolveSelectionToolbarPosition>[0],
    "bounds" | "selection" | "anchorLeft" | "release"
  >;
};

function crossesAssistantReplies(viewport: HTMLElement, range: Range): boolean {
  if (!range.intersectsNode(viewport)) return false;
  let found = false;
  for (const source of viewport.querySelectorAll<HTMLElement>("[data-assistant-citation-source]")) {
    if (!range.intersectsNode(source)) continue;
    if (source.closest("[data-assistant-citation-viewport]") !== viewport) continue;
    const selected = source.ownerDocument.createRange();
    selected.selectNodeContents(source);
    if (selected.comparePoint(range.startContainer, range.startOffset) > 0) continue;
    if (selected.comparePoint(range.endContainer, range.endOffset) < 0) continue;
    if (source.contains(range.startContainer)) {
      selected.setStart(range.startContainer, range.startOffset);
    }
    if (source.contains(range.endContainer)) {
      selected.setEnd(range.endContainer, range.endOffset);
    }
    if (!selected.toString().trim()) continue;
    if (found) return true;
    found = true;
  }
  return false;
}

export function AssistantSelectionToolbar({
  viewport,
  isWorking,
  threadRef,
  onComment,
  getShortcutContext,
  onAskInSideChat,
  readFromHere,
}: {
  viewport: HTMLElement | null;
  isWorking: boolean;
  threadRef: ScopedThreadRef;
  onComment?: (selection: AssistantCommentSelection) => boolean;
  getShortcutContext?: ((target?: EventTarget | null) => ShortcutMatchContext) | undefined;
  /** Starts a side chat whose unsent draft cites the selection; false keeps the selection. */
  onAskInSideChat?: (citation: AssistantCitation) => boolean;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?: {
    readonly canRead: (messageId: MessageId) => boolean;
    readonly read: (messageId: MessageId, node: Node, offset: number) => void;
  };
}) {
<<<<<<< ours
  const gt = useGT();
  const locale = useFormattingLocale();
  const [selection, setSelection] = useState<ToolbarSelection | null>(null);
||||||| base
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft" | "release"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
=======
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft" | "releaseX"
    >;
    sourceAnchor: AssistantCitationSourceAnchor & { range: Range };
  } | null>(null);
>>>>>>> theirs
  const toolbarRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const passage = selection?.passage;
  const tooLong = (passage?.citation.text.length ?? 0) > ASSISTANT_CITATION_MAX_TEXT_LENGTH;

  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const clearSelection = () => {
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const chooseComment = () => {
    if (passage && !tooLong && onComment?.(passage)) clearSelection();
  };
  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const toolbar = toolbarRef.current;
    if (!toolbar || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    const canComment = passage != null && !tooLong && onComment !== undefined;
    if (canComment) {
      const context = getShortcutContext?.(event.target) ?? {
        editableFocus: isEditableFocused(event.target),
      };
      if (
        resolveShortcutCommand(event, keybindings, { context }) === "chat.citeSelection" &&
        // Screen readers can select reply text while focus stays in the composer.
        (!context.editableFocus ||
          (viewport !== null && captureAssistantTextSelection(viewport, view.getSelection())))
      ) {
        event.preventDefault();
        event.stopPropagation();
        chooseComment();
        return;
      }
    }
    if (backgroundThread || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    const target = event.target;
    if ((event.key === "c" || event.key === "C") && !event.repeat) {
      if (
        !canComment ||
        (isElementOfAnyWindow(target) &&
          (target.closest("input, textarea") ||
            ("isContentEditable" in target && target.isContentEditable)))
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      chooseComment();
      return;
    }
    if (event.key !== "Tab" || toolbar.contains(target as Node)) return;
    const action =
      toolbar.querySelector<HTMLButtonElement>("button:enabled") ??
      toolbar.querySelector<HTMLElement>("[data-comment-limit]");
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action.focus({ preventScroll: true });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and places it beside the selection before paint; its size follows the actions shown
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    // Set before measuring: a narrow timeline wraps the actions, which changes the height, and
    // an earlier position near the right edge would wrap them sooner.
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
<<<<<<< ours
      release: onComment ? (selection.placement.release ?? null) : null,
||||||| base
      release: onCite ? (selection.placement.release ?? null) : null,
=======
>>>>>>> theirs
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the working row can move the selection without a scroll or selectionchange
  useEffect(() => {
    if (!isWorking && toolbarRef.current) actionsRef.current?.selectionChanged();
  }, [isWorking]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const clear = () => setSelection(null);
    const update = (releaseX: number | null) => {
      const nativeSelection = view.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection);
      const messageId = captured?.source.dataset.assistantCitationSource;
      const range =
        captured?.range ??
        (nativeSelection?.rangeCount === 1 && !nativeSelection.isCollapsed
          ? nativeSelection.getRangeAt(0)
          : null);
      if (!range || ((!captured || !messageId) && !crossesAssistantReplies(viewport, range))) {
        clear();
        return;
      }
      const rect = range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      // A selection can cross blocks with different clipping ancestors.
      const common = range.commonAncestorContainer;
      const walker = view.document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!range.intersectsNode(node)) continue;
        if (node.parentElement && view.getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = view.document.createRange();
        fragment.selectNodeContents(node);
        if (node === range.startContainer) {
          fragment.setStart(node, range.startOffset);
        }
        if (node === range.endContainer) {
          fragment.setEnd(node, range.endOffset);
        }
        if (!fragment.toString().trim()) continue;
        const lines = Array.from(fragment.getClientRects());
        if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
<<<<<<< ours
        const clips: Pick<DOMRect, "left" | "right" | "top" | "bottom">[] = [viewportRect];
        for (
          let element = node.parentElement;
          element && element !== viewport;
          element = element.parentElement
        ) {
          const style = view.getComputedStyle(element);
          const clipX = style.overflowX !== "visible";
          const clipY = style.overflowY !== "visible";
          if (!clipX && !clipY) continue;
          const bounds = element.getBoundingClientRect();
          const left = bounds.left + element.clientLeft;
          const top = bounds.top + element.clientTop;
          clips.push({
            left: clipX ? left : -Infinity,
            right: clipX ? left + element.clientWidth : Infinity,
            top: clipY ? top : -Infinity,
            bottom: clipY ? top + element.clientHeight : Infinity,
          });
        }
||||||| base
        const clips: Pick<DOMRect, "left" | "right" | "top" | "bottom">[] = [viewportRect];
        for (
          let element = node.parentElement;
          element && element !== viewport;
          element = element.parentElement
        ) {
          const style = getComputedStyle(element);
          const clipX = style.overflowX !== "visible";
          const clipY = style.overflowY !== "visible";
          if (!clipX && !clipY) continue;
          const bounds = element.getBoundingClientRect();
          const left = bounds.left + element.clientLeft;
          const top = bounds.top + element.clientTop;
          clips.push({
            left: clipX ? left : -Infinity,
            right: clipX ? left + element.clientWidth : Infinity,
            top: clipY ? top : -Infinity,
            bottom: clipY ? top + element.clientHeight : Infinity,
          });
        }
=======
        const clips = [viewportRect, ...selectionClipRects(node.parentElement, viewport)];
>>>>>>> theirs
        visible = lines.some((line) => isSelectionRectVisible(line, clips));
      }
      if (!visible) {
        clear();
        return;
      }
      setSelection({
        passage:
          captured && messageId
            ? {
                sourceAnchor: { source: captured.source, range, viewport },
                citation: {
                  version: 1,
                  ...threadRef,
                  messageId: MessageId.make(messageId),
                  ...captured.selector,
                },
              }
            : null,
        placement: {
          // The toolbar may cover the composer to stay below text at the end of the timeline.
          bounds: {
            left: viewportRect.left,
            top: viewportRect.top,
            right: viewportRect.right,
            bottom: view.innerHeight,
          },
          // Text scrolled out of a code block must not push the toolbar away from the rest.
          selection: intersectSelectionRects(rect, [
            viewportRect,
            ...selectionClipRects(
              common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement,
              viewport,
            ),
          ]),
          // The message's own edge, so selections without a release point share one column.
<<<<<<< ours
          anchorLeft: captured?.source.getBoundingClientRect().left ?? rect.left,
          release,
||||||| base
          anchorLeft: captured.source.getBoundingClientRect().left,
          release,
=======
          anchorLeft: captured.source.getBoundingClientRect().left,
          releaseX,
>>>>>>> theirs
        },
      });
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    // The bound command belongs to whichever visible timeline owns the selection; plain C and Tab
    // stay foreground-only.
    if (!hiddenThread) view.document.addEventListener("keydown", handleKeyDown, true);
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", handleKeyDown, true);
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [hiddenThread, threadRef, view, viewport]);

  if (!selection) return null;
<<<<<<< ours
  const messageId = passage?.citation.messageId;
  const readable = messageId !== undefined && readFromHere?.canRead(messageId) === true;
||||||| base
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = (event: MouseEvent<HTMLButtonElement>) => {
    let { sourceAnchor } = selection;
    // Keyboard activation reports detail 0. Keep the editor clear of a tapping finger.
    if (
      event.detail > 0 &&
      !("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch")
    ) {
      const source = sourceAnchor.source.getBoundingClientRect();
      sourceAnchor = {
        ...sourceAnchor,
        clickedAt: { x: event.clientX - source.left, y: event.clientY - source.top },
      };
    }
    if (tooLong || !onCite?.(selection.citation, sourceAnchor)) return false;
    view.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
=======
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = (event: MouseEvent<HTMLButtonElement>) => {
    if (tooLong || !onCite?.(selection.citation, withCiteClick(selection.sourceAnchor, event)))
      return false;
    view.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
>>>>>>> theirs
  const askInSideChat = () => {
    if (passage && !tooLong && onAskInSideChat?.(passage.citation)) clearSelection();
  };
  const read = () => {
    if (!passage) return;
    const { range } = passage.sourceAnchor;
    readFromHere?.read(passage.citation.messageId, range.startContainer, range.startOffset);
    clearSelection();
  };
  if (passage && !onComment && !onAskInSideChat && !readable) return null;
  const commentButton = (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      disabled={tooLong}
      data-assistant-cite-action={hiddenThread ? undefined : tooLong ? "disabled" : "enabled"}
      aria-label={gt`Comment on selection (C)`}
      aria-keyshortcuts="C"
      onClick={chooseComment}
    >
      <MessageSquareTextIcon aria-hidden="true" />
      {gt`Comment`}
      <Kbd aria-hidden="true">C</Kbd>
    </Button>
  );
  return createPortal(
    <AssistantSelectionMenu
      ref={toolbarRef}
<<<<<<< ours
      role="group"
      aria-label={gt`Selected text`}
      className="fixed z-50 flex flex-wrap gap-0.5 dropdown-glass rounded-lg p-1 text-popover-foreground shadow-lg motion-safe:transition-[scale,opacity] motion-safe:duration-150 motion-safe:starting:scale-98 motion-safe:starting:opacity-0"
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      {!passage ? (
        <span className="flex min-h-7 items-center gap-1.5 px-2 text-xs text-muted-foreground">
          <MessageSquareTextIcon aria-hidden="true" className="size-3.5 shrink-0" />
          {gt`Select within one reply to comment`}
        </span>
      ) : null}
      {passage && onComment ? (
        tooLong ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  tabIndex={0}
                  data-comment-limit=""
                  className="inline-flex [&>button]:pointer-events-none"
                />
              }
            >
              {commentButton}
            </TooltipTrigger>
            <TooltipPopup role="tooltip">
              {gt`Select up to ${{ limit: ASSISTANT_CITATION_MAX_TEXT_LENGTH.toLocaleString(locale) }} characters to comment.`}
            </TooltipPopup>
          </Tooltip>
        ) : (
          commentButton
        )
      ) : null}
      {passage && onAskInSideChat ? (
        <Button type="button" size="sm" variant="ghost" disabled={tooLong} onClick={askInSideChat}>
          <MessagesSquareIcon aria-hidden="true" />
          {gt`Ask in side chat`}
        </Button>
      ) : null}
      {readable ? (
        <Button type="button" size="sm" variant="ghost" onClick={read}>
          <Volume2Icon aria-hidden="true" />
          {gt`Read from here`}
        </Button>
      ) : null}
    </div>,
    portalContainer ?? view.document.body,
||||||| base
      role="toolbar"
      aria-label={gt`Selection actions`}
      className="fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      {onCite ? (
        <Button
          ref={citeButtonRef}
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          data-assistant-cite-action={hiddenThread ? undefined : tooLong ? "disabled" : "enabled"}
          aria-label={tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`}
          onClick={cite}
        >
          <QuoteIcon aria-hidden="true" />
          {tooLong
            ? gt`Shorten selection`
            : gt({ context: "verb, button that quotes the selected text" })`Cite`}
        </Button>
      ) : null}
      {onAskInSideChat ? (
        <Button type="button" size="sm" variant="ghost" disabled={tooLong} onClick={askInSideChat}>
          <MessagesSquareIcon aria-hidden="true" />
          {gt`Ask in side chat`}
        </Button>
      ) : null}
      {readable ? (
        <Button type="button" size="sm" variant="ghost" onClick={read}>
          <Volume2Icon aria-hidden="true" />
          {gt`Read from here`}
        </Button>
      ) : null}
    </div>,
    portalContainer ?? document.body,
=======
      citeButtonRef={citeButtonRef}
      tooLong={tooLong}
      onCite={onCite && cite}
      onAskInSideChat={onAskInSideChat && askInSideChat}
      onRead={readable ? read : undefined}
      dismiss={dismiss}
    />,
    portalContainer ?? document.body,
>>>>>>> theirs
  );
}
