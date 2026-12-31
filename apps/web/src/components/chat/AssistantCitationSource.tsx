import type { LegendListRef } from "@legendapp/list/react";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type M, useMessages, msg } from "gt-react";
import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import {
  resolveAssistantCitationRange,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { toastManager } from "../ui/toast";
import { observeResize } from "~/lib/observeResize";
import { ASSISTANT_CITATION_COMMENT_HIGHLIGHT, ASSISTANT_CITATION_HIGHLIGHT, retainAssistantCitationRange } from "~/lib/assistantCitationHighlights";
import { TranscriptMarkers, type TranscriptCommentMarker, type TranscriptMarkerActions } from "./comments/TranscriptMarkers";

const CITATION_PULSE_DURATION_MS = 650;
const CITATION_HIGHLIGHT_HOLD_MS = 1575;
const CITATION_HIGHLIGHT_FADE_MS = 450;
const CITATION_HIGHLIGHT_TOTAL_MS =
  1.5 * CITATION_PULSE_DURATION_MS + CITATION_HIGHLIGHT_HOLD_MS + CITATION_HIGHLIGHT_FADE_MS;
const CITATION_HIGHLIGHT_OPACITY = "--assistant-citation-highlight-opacity";
const CITATION_HIGHLIGHT_PEAK = 1;

export function observeAssistantCitationCommentSource({
  anchor,
  anchorName,
  citation,
  onUnavailable,
}: {
  anchor: AssistantCitationSourceAnchor;
  anchorName: string;
  citation: AssistantCitation;
  onUnavailable: () => void;
}): () => void {
<<<<<<< ours
  const { source, range, viewport } = anchor;
  let releaseHighlight: (() => void) | undefined;
||||||| base
  const { source, range, viewport } = anchor;
  const view = source.ownerDocument.defaultView;
  const registry = view?.CSS?.highlights;
  const body = source.ownerDocument.body;
  let highlight: Highlight | null = null;
=======
  const { source, viewport } = anchor;
  const range = "frame" in anchor.range ? null : anchor.range;
  const view = source.ownerDocument.defaultView;
  const registry = view?.CSS?.highlights;
  const body = source.ownerDocument.body;
  let highlight: Highlight | null = null;
>>>>>>> theirs
  let stopped = false;
  const observer = new MutationObserver((records) => {
    if (stopped) return;
    const sourceChanged = records.some((record) => source.contains(record.target));
    validate(sourceChanged);
  });
  const dispose = () => {
    if (stopped) return;
    stopped = true;
    observer.disconnect();
<<<<<<< ours
    releaseHighlight?.();
||||||| base
    if (!highlight) return;
    highlight.delete(range);
    if (highlight.size === 0 && registry?.get(COMMENT_HIGHLIGHT_NAME) === highlight) {
      registry.delete(COMMENT_HIGHLIGHT_NAME);
      body.removeAttribute(COMMENT_HIGHLIGHT_MARKER);
    }
=======
    // Another citation of this message may have opened its comment box since.
    if (source.style.getPropertyValue("anchor-name") === anchorName) {
      source.style.removeProperty("anchor-name");
    }
    if (!highlight || !range) return;
    highlight.delete(range);
    if (highlight.size === 0 && registry?.get(COMMENT_HIGHLIGHT_NAME) === highlight) {
      registry.delete(COMMENT_HIGHLIGHT_NAME);
      body.removeAttribute(COMMENT_HIGHLIGHT_MARKER);
    }
>>>>>>> theirs
  };
  const unavailable = () => {
    if (stopped) return;
    dispose();
    onUnavailable();
  };
  const validate = (sourceChanged: boolean): boolean => {
    if (!source.isConnected || !viewport.contains(source)) {
      unavailable();
      return false;
    }
    if (!range) return true;
    if (
      sourceChanged ||
      range.collapsed ||
      !source.contains(range.startContainer) ||
      !source.contains(range.endContainer)
    ) {
      const repaired = resolveAssistantCitationRange(source, citation);
      if (!repaired) {
        unavailable();
        return false;
      }
      releaseHighlight?.();
      range.setStart(repaired.startContainer, repaired.startOffset);
      range.setEnd(repaired.endContainer, repaired.endOffset);
      releaseHighlight = retainAssistantCitationRange(
        source.ownerDocument,
        ASSISTANT_CITATION_COMMENT_HIGHLIGHT,
        range,
      );
    }
    return true;
  };

  if (!validate(false)) return dispose;
<<<<<<< ours
  releaseHighlight ??= retainAssistantCitationRange(
    source.ownerDocument,
    ASSISTANT_CITATION_COMMENT_HIGHLIGHT,
    range,
  );
||||||| base
  if (view?.Highlight && registry) {
    const existing = registry.get(COMMENT_HIGHLIGHT_NAME);
    highlight = existing ?? new view.Highlight();
    highlight.add(range);
    if (!existing) {
      registry.set(COMMENT_HIGHLIGHT_NAME, highlight);
      body.setAttribute(COMMENT_HIGHLIGHT_MARKER, "");
    }
  }
=======
  source.style.setProperty("anchor-name", anchorName);
  if (range && view?.Highlight && registry) {
    const existing = registry.get(COMMENT_HIGHLIGHT_NAME);
    highlight = existing ?? new view.Highlight();
    highlight.add(range);
    if (!existing) {
      registry.set(COMMENT_HIGHLIGHT_NAME, highlight);
      body.setAttribute(COMMENT_HIGHLIGHT_MARKER, "");
    }
  }
>>>>>>> theirs
  observer.observe(viewport, { childList: true, subtree: true, characterData: true });
  return dispose;
}

export interface AssistantCitationRequest {
  citation: AssistantCitation;
  key: string;
}

/** Navigation owns activation state across virtual row remounts. */
export interface AssistantCitationTarget extends AssistantCitationRequest {
  activationRef: RefObject<{
    scrolled: boolean;
    dismissed: boolean;
    cancelScroll?: () => void;
    pulse?: { startedAt: number; reducedMotion: boolean };
  }>;
  onComplete: () => void;
}

function observeAssistantCitationSource(
  {
    root,
    itemKey,
    request,
    list,
    textInFrame,
  }: {
    root: HTMLElement;
    itemKey: string;
    request: AssistantCitationTarget;
    list: LegendListRef;
    textInFrame: boolean;
  },
  m: M,
) {
  const activation = request.activationRef.current;
  if (activation.dismissed) return;
  const scrollNode = list.getScrollableNode();
  if (!(scrollNode instanceof HTMLElement)) return;
  const view = root.ownerDocument.defaultView as (Window & typeof globalThis) | null;
  const reducedMotion = view?.matchMedia("(prefers-reduced-motion: reduce)").matches ?? false;
  let releaseHighlight: (() => void) | null = null;
  let ownedRange: Range | null = null;
  let selected: { range: Range; snapshot: Range } | null = null;
  let frame: number | null = null;
  let scrolling = false;
  let stopped = false;
  let pulseAnimation: Animation | null = null;
  let canReplaceSelection = !activation.scrolled;
  const ownsSelection = (selection: Selection | null) =>
    selected !== null &&
    selection?.rangeCount === 1 &&
    selection.getRangeAt(0) === selected.range &&
    selected.range.startContainer === selected.snapshot.startContainer &&
    selected.range.startOffset === selected.snapshot.startOffset &&
    selected.range.endContainer === selected.snapshot.endContainer &&
    selected.range.endOffset === selected.snapshot.endOffset;
  const clear = () => {
    releaseHighlight?.();
    releaseHighlight = null;
    ownedRange = null;
    const selection = selected ? root.ownerDocument.getSelection() : null;
    if (selected && ownsSelection(selection)) selection?.removeRange(selected.range);
    selected = null;
    if (!root.hasAttribute("data-transcript-citation-highlight"))
      delete root.dataset.citationHighlighted;
  };
  const finishHighlight = () => {
    if (stopped) return;
    activation.dismissed = true;
    dispose();
  };
  const highlight = () => {
    frame = null;
    if (stopped || activation.dismissed || !root.isConnected || !scrollNode.contains(root)) {
      clear();
      return;
    }
    if (
      activation.pulse &&
      performance.now() - activation.pulse.startedAt >= CITATION_HIGHLIGHT_TOTAL_MS
    ) {
      finishHighlight();
      return;
    }
    const state = list.getState();
    const index = state.indexByKey(itemKey);
    if (index === undefined || !(state.sizeAtIndex(index) > 0)) return;
    const range = resolveAssistantCitationRange(root, request.citation);
    const rect = (range ?? root).getBoundingClientRect();
    if (rect.height <= 0 || scrollNode.clientHeight <= 0) {
      clear();
      return;
    }
    if (!activation.scrolled) {
      if (scrolling) return;
      const scrollRect = scrollNode.getBoundingClientRect();
      const offset = Math.max(
        0,
        Math.min(
          scrollNode.scrollHeight - scrollNode.clientHeight,
          state.scroll + rect.top - scrollRect.top - Math.min(120, scrollNode.clientHeight / 3),
        ),
      );
      if (Math.abs(offset - state.scroll) > 1) {
        scrolling = true;
        void list.scrollToOffset({ offset, animated: !reducedMotion }).then(
          () => {
            scrolling = false;
            if (!stopped && !activation.dismissed) schedule();
          },
          () => {
            scrolling = false;
            if (stopped || activation.dismissed) return;
            activation.dismissed = true;
            clear();
            request.onComplete();
            toastManager.add({
              type: "warning",
              title: m(msg("Could not open the cited response")),
              description: m(msg("Click the citation to try again.")),
            });
          },
        );
        return;
      }
      if (rect.bottom <= scrollRect.top || rect.top >= scrollRect.bottom) return;
      activation.scrolled = true;
      request.onComplete();
      // Screen readers follow focus, not scroll; leave someone already typing alone.
      const active = root.ownerDocument.activeElement;
      if (
        !(active instanceof HTMLElement) ||
        !(active.isContentEditable || active.matches("input, textarea, select"))
      ) {
        root.focus({ preventScroll: true });
      }
      if (!range && !textInFrame) {
        toastManager.add({
          type: "warning",
          title: m(msg("The quoted text has changed")),
          description: m(msg("Showing the source response. The saved quote is unchanged.")),
        });
      }
    }
    if (!range) {
      finishHighlight();
      return;
    }
    if (view?.Highlight && view.CSS.highlights) {
      releaseHighlight?.();
      releaseHighlight = retainAssistantCitationRange(
        root.ownerDocument,
        ASSISTANT_CITATION_HIGHLIGHT,
        range,
      );
      ownedRange = range;
      root.dataset.citationHighlighted = "true";
    } else {
      const selection = root.ownerDocument.getSelection();
      if (selection && (canReplaceSelection || ownsSelection(selection))) {
        selection.removeAllRanges();
        selection.addRange(range);
        selected = { range: selection.getRangeAt(0), snapshot: range.cloneRange() };
        canReplaceSelection = false;
        ownedRange = range;
        root.dataset.citationHighlighted = "true";
      } else {
        finishHighlight();
        return;
      }
    }
    if (!pulseAnimation) {
      const restingOpacity =
        Number(view?.getComputedStyle(root).getPropertyValue(CITATION_HIGHLIGHT_OPACITY)) || 0;
      const pulse = (activation.pulse ??= {
        startedAt: performance.now(),
        reducedMotion,
      });
      const at = (milliseconds: number) => milliseconds / CITATION_HIGHLIGHT_TOTAL_MS;
      const holdEnd = at(CITATION_HIGHLIGHT_TOTAL_MS - CITATION_HIGHLIGHT_FADE_MS);
      pulseAnimation = root.animate(
        pulse.reducedMotion
          ? [
              { offset: 0, [CITATION_HIGHLIGHT_OPACITY]: CITATION_HIGHLIGHT_PEAK },
              { offset: holdEnd, [CITATION_HIGHLIGHT_OPACITY]: CITATION_HIGHLIGHT_PEAK },
              { offset: 1, [CITATION_HIGHLIGHT_OPACITY]: restingOpacity },
            ]
          : [
              { offset: 0, [CITATION_HIGHLIGHT_OPACITY]: restingOpacity },
              {
                offset: at(CITATION_PULSE_DURATION_MS * 0.5),
                [CITATION_HIGHLIGHT_OPACITY]: CITATION_HIGHLIGHT_PEAK,
              },
              {
                offset: at(CITATION_PULSE_DURATION_MS),
                [CITATION_HIGHLIGHT_OPACITY]: restingOpacity,
              },
              {
                offset: at(CITATION_PULSE_DURATION_MS * 1.5),
                [CITATION_HIGHLIGHT_OPACITY]: CITATION_HIGHLIGHT_PEAK,
              },
              { offset: holdEnd, [CITATION_HIGHLIGHT_OPACITY]: CITATION_HIGHLIGHT_PEAK },
              { offset: 1, [CITATION_HIGHLIGHT_OPACITY]: restingOpacity },
            ],
        { duration: CITATION_HIGHLIGHT_TOTAL_MS, easing: "ease-in-out" },
      );
      pulseAnimation.id = "t3-assistant-citation-pulse";
      pulseAnimation.currentTime = Math.max(0, performance.now() - pulse.startedAt);
      void pulseAnimation.finished.then(finishHighlight, () => {});
    }
  };
  const schedule = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(highlight);
  };
  const observer = new MutationObserver((records) => {
    const rangeMoved =
      ownedRange !== null &&
      (ownedRange.collapsed ||
        !root.contains(ownedRange.startContainer) ||
        !root.contains(ownedRange.endContainer));
    if (rangeMoved) {
      canReplaceSelection ||= selected !== null && ownsSelection(root.ownerDocument.getSelection());
      clear();
    }
    if (
      rangeMoved ||
      records.some(
        (record) =>
          root.contains(record.target) ||
          [...record.addedNodes, ...record.removedNodes].some((node) => node.contains(root)),
      )
    ) {
      schedule();
    }
  });
  observer.observe(scrollNode, { childList: true, characterData: true, subtree: true });
  const stopObservingResize = observeResize([root, scrollNode], schedule);
  const state = list.getState();
  const unsubscribe = [
    state.listenToPosition(itemKey, schedule),
    state.listen("totalSize", schedule),
    state.listen("headerSize", schedule),
  ];
  const cancelScroll = () => {
    if (scrolling) {
      scrolling = false;
      void list.scrollToOffset({
        // Legend may defer reading the offset until after the user scrolls.
        get offset() {
          return scrollNode.scrollTop;
        },
        animated: false,
      });
    }
  };
  activation.cancelScroll = cancelScroll;
  schedule();
  const dispose = () => {
    if (stopped) return;
    stopped = true;
    cancelScroll();
    pulseAnimation?.cancel();
    if (frame !== null) cancelAnimationFrame(frame);
    observer.disconnect();
    stopObservingResize();
    for (const stop of unsubscribe) stop();
    if (activation.cancelScroll === cancelScroll) delete activation.cancelScroll;
    clear();
  };
  return dispose;
}

export function AssistantCitationSource({
  messageId,
  threadRef,
  itemKey,
  request,
  listRef,
<<<<<<< ours
  commentMarkers,
  markerActions,
||||||| base
=======
  textInFrame = false,
>>>>>>> theirs
  children,
}: {
  messageId: MessageId;
  threadRef?: ScopedThreadRef;
  itemKey: string;
  request: AssistantCitationTarget | null;
  listRef: RefObject<LegendListRef | null>;
<<<<<<< ours
  commentMarkers?: ReadonlyArray<TranscriptCommentMarker> | undefined;
  markerActions?: TranscriptMarkerActions | undefined;
||||||| base
=======
  /** The text sits in a sandboxed frame, where a quote can be neither found nor called changed. */
  textInFrame?: boolean;
>>>>>>> theirs
  children: ReactNode;
}) {
  const m = useMessages();
  const rootRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes this message's DOM for a citation reveal request and scrolls the LegendList to it
  useEffect(() => {
    const root = rootRef.current;
    const list = listRef.current;
    if (!root || !list || !request || request.citation.messageId !== messageId) return;
    return observeAssistantCitationSource({ root, itemKey, request, list, textInFrame }, m);
  }, [itemKey, listRef, messageId, request, textInFrame, m]);

  const hasSentMarkers = commentMarkers?.some((marker) => marker.state !== "held");

  return (
    <div className="relative">
      <div
        ref={rootRef}
        tabIndex={-1}
        className="outline-none data-transcript-citation-highlight:[--assistant-citation-highlight-opacity:0.36]"
        data-citation-highlighted={hasSentMarkers ? "true" : undefined}
        data-transcript-citation-highlight={hasSentMarkers ? "" : undefined}
        data-assistant-citation-source={messageId}
        data-assistant-citation-environment={threadRef?.environmentId}
        data-assistant-citation-thread={threadRef?.threadId}
      >
        {children}
      </div>
      {commentMarkers?.length && markerActions ? (
        <TranscriptMarkers sourceRef={rootRef} markers={commentMarkers} actions={markerActions} />
      ) : null}
    </div>
  );
}
