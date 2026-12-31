import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey, parseThreadKey } from "@t3tools/client-runtime/state/entities";
import { turnItemIsWithdrawnReply } from "@t3tools/client-runtime/state/turn-item-presentation";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import {
  createContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

import {
  ASSISTANT_CITATION_COMMENT_HIGHLIGHT,
  ASSISTANT_CITATION_HIGHLIGHT,
  ASSISTANT_CITATION_HOT_HIGHLIGHT,
  observeAssistantCitationSourceMutations,
  retainAssistantCitationRange,
} from "~/lib/assistantCitationHighlights";
import {
  resolveAssistantCitationRange,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { environmentThreadDetails } from "../../../state/threads";
import { formatShortTimestamp } from "../../../timestampFormat";
import { Popover, PopoverPopup } from "../../ui/popover";
import type { AssistantCommentSelection } from "../AssistantSelectionToolbar";
import { commentMarkers, type CommentMarker, type HeldComment } from "./heldComments.logic";
import { useHeldCommentsStore } from "./heldCommentsStore";

type PendingMessage = { readonly id: string; readonly text: string; readonly createdAt: string };
type MarkerMessage = Parameters<typeof commentMarkers>[0]["messages"][number];

export type TranscriptCommentMarker = CommentMarker & { readonly key: string };
type MarkersByMessage = ReadonlyMap<string, ReadonlyArray<TranscriptCommentMarker>>;

export interface TranscriptMarkerActions {
  readonly edit:
    | ((selection: AssistantCommentSelection & { heldId: string }) => boolean)
    | undefined;
  readonly reveal: (citation: AssistantCitation) => void;
  readonly timestampFormat: Parameters<typeof formatShortTimestamp>[1];
}

export const TranscriptMarkersContext = createContext<{
  readonly byMessage: MarkersByMessage;
  readonly actions: TranscriptMarkerActions;
} | null>(null);

const EMPTY_HELD: ReadonlyArray<HeldComment> = [];
const EMPTY_MARKERS: MarkersByMessage = new Map();
const EMPTY_PENDING: ReadonlyArray<PendingMessage> = [];
interface TimelineMarkerInputs {
  readonly timeline: ReadonlyArray<CommentMarker>;
  readonly pending: ReadonlyArray<PendingMessage>;
  readonly visibleIds: ReadonlySet<string>;
}

const NO_MARKER_ATOM = Atom.make<TimelineMarkerInputs>({
  timeline: [],
  pending: EMPTY_PENDING,
  visibleIds: new Set<string>(),
});

const heldCommentsAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => {
    const store = useHeldCommentsStore;
    const read = () =>
      Object.hasOwn(store.getState().byThread, key) ? store.getState().byThread[key]! : EMPTY_HELD;
    get.addFinalizer(
      store.subscribe((state, previous) => {
        if (state.byThread[key] !== previous.byThread[key]) get.setSelf(read());
      }),
    );
    return read();
  }).pipe(Atom.setIdleTTL(0)),
);

const commentMarkersAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get): TimelineMarkerInputs => {
    const held = get(heldCommentsAtomFamily(scopedThreadKey(ref)));
    const items = get(environmentThreadDetails.timelineVisibleTurnItemsAtom(ref));
    const queued = get(environmentThreadDetails.queueWorkflowAtom(ref));
    const pending = new Map<string, PendingMessage>();
    const visibleIds = new Set<string>();
    const messages: MarkerMessage[] = [];
    for (const { item } of items) {
      if (
        (item.type !== "user_message" && item.type !== "assistant_message") ||
        turnItemIsWithdrawnReply(item)
      )
        continue;
      const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
      if (
        item.type === "user_message" &&
        item.inputIntent === "queued_turn" &&
        item.status === "pending"
      ) {
        pending.set(item.messageId, { id: item.messageId, text: item.text, createdAt });
      } else {
        if (item.type === "user_message") visibleIds.add(item.messageId);
        messages.push({
          id: item.messageId,
          role: item.type === "user_message" ? "user" : "assistant",
          text: item.text,
          createdAt:
            item.type === "assistant_message" && item.completedAt
              ? DateTime.formatIso(item.completedAt)
              : createdAt,
          finished:
            item.type === "assistant_message" && item.status === "completed" && !item.streaming,
        });
      }
    }
    for (const { messageId, message, text } of queued?.queuedRuns ?? []) {
      if (message)
        pending.set(messageId, {
          id: messageId,
          text,
          createdAt: DateTime.formatIso(message.createdAt),
        });
    }
    return {
      timeline: commentMarkers({ held, messages }),
      pending: [...pending.values()],
      visibleIds,
    };
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-comment-markers:${key}`));
});

export function useTranscriptCommentMarkers(
  ref: ScopedThreadRef | null,
  loading: boolean,
  optimisticMessages: ReadonlyArray<PendingMessage> = EMPTY_PENDING,
): MarkersByMessage {
  const { timeline, pending, visibleIds } = useAtomValue(
    ref === null || loading ? NO_MARKER_ATOM : commentMarkersAtomFamily(threadKey(ref)),
  );
  if (ref === null || loading) return EMPTY_MARKERS;
  const { environmentId, threadId } = ref;

  const byMessage = new Map<string, TranscriptCommentMarker[]>();
  const trayCounts = new Map<string, number>();
  const messageCounts = new Map<string, number>();
  function add(marker: CommentMarker, pendingDelivery = false) {
    const { citation, heldId, userMessageId } = marker;
    if (
      citation.environmentId !== environmentId ||
      citation.threadId !== threadId ||
      !citation.comment?.trim()
    )
      return;
    const number =
      userMessageId === undefined ? marker.number : (messageCounts.get(userMessageId) ?? 0) + 1;
    if (userMessageId !== undefined) messageCounts.set(userMessageId, number);
    if (heldId !== undefined || pendingDelivery) {
      const link = serializeAssistantCitation(citation);
      const count = trayCounts.get(link) ?? 0;
      if (heldId !== undefined) trayCounts.set(link, count + 1);
      else if (count > 0) {
        trayCounts.set(link, count - 1);
        return;
      }
    }
    const key = heldId === undefined ? `message:${userMessageId}:${number}` : `held:${heldId}`;
    const entry = {
      ...marker,
      key,
      number,
      state: pendingDelivery ? ("held" as const) : marker.state,
    };
    const existing = byMessage.get(citation.messageId);
    if (existing) existing.push(entry);
    else byMessage.set(citation.messageId, [entry]);
  }
  for (const marker of timeline) add(marker);
  const pendingById = new Map(pending.map((message) => [message.id, message]));
  for (const message of optimisticMessages) {
    if (!pendingById.has(message.id)) pendingById.set(message.id, message);
  }
  const awaitingDelivery = [...pendingById.values()]
    .filter(({ id }) => !visibleIds.has(id))
    .map((message) => ({ ...message, role: "user" as const, finished: false }));
  for (const marker of commentMarkers({ held: EMPTY_HELD, messages: awaitingDelivery }))
    add(marker, true);
  return byMessage.size === 0 ? EMPTY_MARKERS : byMessage;
}

const HOVER_HIDE_DELAY_MS = 140;
const PIP_HEIGHT = 16;

interface MarkerLayout {
  readonly key: string;
  readonly range: Range;
  readonly rects: ReadonlyArray<DOMRect>;
  readonly x: number;
  readonly y: number;
}

function relativeTextRects(source: HTMLElement, bounds: DOMRect) {
  const walker = source.ownerDocument.createTreeWalker(source, NodeFilter.SHOW_TEXT);
  const range = source.ownerDocument.createRange();
  const rects: DOMRect[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (rect.width > 0 && rect.height > 0) rects.push(relativeRect(rect, bounds));
    }
  }
  return rects;
}

function relativeRect(rect: DOMRect, bounds: DOMRect) {
  return new DOMRect(rect.left - bounds.left, rect.top - bounds.top, rect.width, rect.height);
}

function intersects(first: DOMRect, second: DOMRect) {
  return (
    first.left < second.right &&
    first.right > second.left &&
    first.top < second.bottom &&
    first.bottom > second.top
  );
}

const markerStyles = {
  held: "bg-primary/15 text-foreground dark:bg-primary/40",
  sent: "inset-ring inset-ring-muted-foreground/40 text-muted-foreground",
  answered: "bg-success/16 text-success-foreground",
} satisfies Record<CommentMarker["state"], string>;

export function TranscriptMarkers({
  sourceRef,
  markers,
  actions,
}: {
  sourceRef: RefObject<HTMLDivElement | null>;
  markers: ReadonlyArray<TranscriptCommentMarker>;
  actions: TranscriptMarkerActions;
}) {
  const gt = useGT();
  const [{ layout, clearance, inConversationArea }, setLayout] = useState<{
    layout: ReadonlyArray<MarkerLayout>;
    clearance: number;
    inConversationArea: boolean;
  }>({ layout: [], clearance: 0, inConversationArea: false });
  const [popup, setPopup] = useState<{
    key: string;
    anchor: HTMLButtonElement;
    open: boolean;
  } | null>(null);
  const buttonsRef = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeMarker = markers.find(({ key }) => key === popup?.key);
  const activeRange = layout.find(({ key }) => key === popup?.key)?.range;

  function cancelHide() {
    if (hideTimer.current !== null) clearTimeout(hideTimer.current);
    hideTimer.current = null;
  }

  function hide() {
    cancelHide();
    setPopup((previous) => (previous?.open ? { ...previous, open: false } : previous));
  }

  function hideSoon() {
    if (hideTimer.current === null) hideTimer.current = setTimeout(hide, HOVER_HIDE_DELAY_MS);
  }

  function show(key: string, anchor: HTMLButtonElement) {
    cancelHide();
    setPopup((previous) =>
      previous?.anchor === anchor && previous.open ? previous : { key, anchor, open: true },
    );
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the marker overlay tracks the browser's rendered text ranges
  useLayoutEffect(() => {
    const source = sourceRef.current;
    const view = source?.ownerDocument.defaultView;
    if (!source || !view) return;
    let frame: number | null = null;
    let release: Array<() => void> = [];
    const update = () => {
      frame = null;
      release.forEach((dispose) => dispose());
      release = [];
      const bounds = source.getBoundingClientRect();
      const occupied = relativeTextRects(source, bounds);
      let nextClearance = 0;
      const next = markers.flatMap((marker) => {
        const range = resolveAssistantCitationRange(source, marker.citation);
        if (!range) return [];
        const rects = [...range.getClientRects()].filter(
          ({ width, height }) => width > 0 && height > 0,
        );
        const last = rects.at(-1);
        if (!last) return [];
        const name =
          marker.state === "held"
            ? ASSISTANT_CITATION_COMMENT_HIGHLIGHT
            : ASSISTANT_CITATION_HIGHLIGHT;
        release.push(retainAssistantCitationRange(source.ownerDocument, name, range));
        const end = range.cloneRange();
        end.collapse(false);
        const caret = end.getBoundingClientRect();
        const endX = (caret.height > 0 ? caret.right : last.right) - bounds.left + 3;
        const endY = last.top - bounds.top + (last.height - PIP_HEIGHT) / 2;
        const width = Math.max(
          16,
          String(marker.number).length * 6 + (marker.state === "answered" ? 20 : 8),
        );
        const x = Math.max(0, Math.min(endX, bounds.width - width));
        const lineEnd = (y: number, from: number) =>
          occupied.reduce(
            (right, rect) =>
              rect.bottom > y && rect.top < y + PIP_HEIGHT
                ? Math.max(right, rect.right + 3)
                : right,
            from,
          );
        const below = last.bottom - bounds.top + 2;
        const fit = [
          new DOMRect(endX, endY, width, PIP_HEIGHT),
          new DOMRect(x, below, width, PIP_HEIGHT),
          new DOMRect(x, last.top - bounds.top - PIP_HEIGHT - 2, width, PIP_HEIGHT),
          new DOMRect(lineEnd(below, x), below, width, PIP_HEIGHT),
          new DOMRect(lineEnd(endY, x), endY, width, PIP_HEIGHT),
        ].find(
          (rect) =>
            rect.top >= 0 &&
            rect.right <= bounds.width &&
            !occupied.some((other) => intersects(rect, other)),
        );
        const placement = fit ?? new DOMRect(x, bounds.height + nextClearance, width, PIP_HEIGHT);
        if (placement.bottom > bounds.height) {
          nextClearance = Math.max(nextClearance, placement.bottom - bounds.height + 2);
        }
        occupied.push(placement);
        return [
          {
            key: marker.key,
            range,
            rects: rects.map((rect) => relativeRect(rect, bounds)),
            x: placement.x,
            y: placement.y,
          },
        ];
      });
      setLayout({
        layout: next,
        clearance: nextClearance,
        inConversationArea: source.closest('[data-workspace-area="conversation"]') !== null,
      });
    };
    const schedule = () => {
      if (frame === null) frame = view.requestAnimationFrame(update);
    };
    const stopMutations = observeAssistantCitationSourceMutations(source, schedule);
    const stopResize = observeResize(source, schedule);
    source.addEventListener("scroll", schedule, true);
    schedule();
    return () => {
      stopMutations();
      stopResize();
      source.removeEventListener("scroll", schedule, true);
      if (frame !== null) view.cancelAnimationFrame(frame);
      release.forEach((dispose) => dispose());
    };
  }, [markers, sourceRef]);

  const onPassageMove = useEffectEvent((event: PointerEvent, source: HTMLElement) => {
    if (
      event.pointerType === "touch" ||
      source.ownerDocument.getSelection()?.isCollapsed === false
    ) {
      hideSoon();
      return;
    }
    const root = source.getBoundingClientRect();
    const x = event.clientX - root.left;
    const y = event.clientY - root.top;
    const index = layout.findIndex(({ rects }) =>
      rects.some((rect) => x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom),
    );
    const button = buttonsRef.current?.querySelector<HTMLButtonElement>(
      `[data-marker-index="${index}"]`,
    );
    const key = layout[index]?.key;
    if (button && key !== undefined) show(key, button);
    else hideSoon();
  });
  const onPassageLeave = useEffectEvent(hideSoon);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for pointer hits on the painted text without intercepting text selection
  useEffect(() => {
    const source = sourceRef.current;
    if (!source) return;
    const onMove = (event: PointerEvent) => onPassageMove(event, source);
    const onLeave = () => onPassageLeave();
    source.addEventListener("pointermove", onMove);
    source.addEventListener("pointerleave", onLeave);
    return () => {
      source.removeEventListener("pointermove", onMove);
      source.removeEventListener("pointerleave", onLeave);
      if (hideTimer.current !== null) clearTimeout(hideTimer.current);
    };
  }, [sourceRef]);

  const popupOpen = popup?.open === true && activeMarker !== undefined && activeRange !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the CSS highlight registry mirrors the visible popover
  useEffect(() => {
    if (!popupOpen || !activeRange) return;
    const source = sourceRef.current;
    if (source)
      return retainAssistantCitationRange(
        source.ownerDocument,
        ASSISTANT_CITATION_HOT_HIGHLIGHT,
        activeRange,
      );
  }, [activeRange, popupOpen, sourceRef]);

  const time = activeMarker?.answeredAt ?? activeMarker?.sentAt;
  const displayTime = time === undefined ? "" : formatShortTimestamp(time, actions.timestampFormat);
  const meta =
    activeMarker?.state === "answered"
      ? gt`Answered ${{ time: displayTime }}`
      : activeMarker?.state === "sent"
        ? gt`Sent ${{ time: displayTime }}`
        : activeMarker?.heldId !== undefined && actions.edit
          ? gt`Click to edit or remove`
          : gt`Awaiting delivery`;

  return (
    <div
      className="pointer-events-none"
      style={{ height: clearance }}
      data-thread-find-ignore="true"
    >
      <div ref={buttonsRef} className="absolute inset-0">
        {layout.map(({ key, range, x, y }, index) => {
          const marker = markers.find((candidate) => candidate.key === key);
          if (!marker) return null;
          const { citation, heldId, number, state } = marker;
          const edit = heldId !== undefined ? actions.edit : undefined;
          const label = !edit
            ? gt`Go to comment ${{ number }}`
            : inConversationArea
              ? gt`Edit transcript comment ${{ number }}`
              : gt`Edit comment ${{ number }}`;
          return (
            <button
              key={key}
              type="button"
              data-marker-index={index}
              data-transcript-comment-marker={state}
              aria-label={label}
              className={cn(
                "pointer-events-auto absolute z-10 inline-flex h-4 min-w-4 select-none items-center justify-center gap-0.5 rounded-sm px-1 text-3xs/3.5 font-semibold tabular-nums focus-visible:outline-2 focus-visible:outline-ring",
                markerStyles[state],
              )}
              style={{ left: x, top: y }}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") show(key, event.currentTarget);
              }}
              onPointerLeave={hideSoon}
              onFocus={(event) => show(key, event.currentTarget)}
              onBlur={hideSoon}
              onClick={(event) => {
                event.stopPropagation();
                hide();
                if (edit && heldId !== undefined) {
                  const source = sourceRef.current;
                  const viewport = source?.closest<HTMLElement>(
                    "[data-assistant-citation-viewport]",
                  );
                  if (source && viewport)
                    edit({
                      heldId,
                      citation,
                      sourceAnchor: {
                        source,
                        range: range.cloneRange(),
                        viewport,
                      } satisfies AssistantCitationSourceAnchor,
                    });
                } else actions.reveal(citation);
              }}
            >
              {state === "answered" ? (
                <CheckIcon aria-hidden="true" className="size-2.5" strokeWidth={2.6} />
              ) : null}
              {number}
            </button>
          );
        })}
        <Popover
          open={popupOpen}
          onOpenChange={(open) => {
            if (!open) hide();
          }}
        >
          <PopoverPopup
            role="tooltip"
            tooltipStyle
            anchor={popup?.anchor ?? null}
            align="start"
            sideOffset={6}
            initialFocus={false}
            finalFocus={false}
            className="pointer-events-auto"
            onPointerEnter={cancelHide}
            onPointerLeave={hideSoon}
          >
            <div className="w-max max-w-[min(18rem,calc(100vw-3rem))]">
              <div className="whitespace-pre-wrap wrap-anywhere">
                {activeMarker?.citation.comment}
              </div>
              <div className="mt-1 flex items-center gap-1 text-muted-foreground tabular-nums">
                {activeMarker?.state === "answered" ? (
                  <CheckIcon aria-hidden="true" className="size-3" />
                ) : null}
                {meta}
              </div>
            </div>
          </PopoverPopup>
        </Popover>
      </div>
    </div>
  );
}
