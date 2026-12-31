import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";

import { resolveAssistantCitationRange } from "./assistantTextSelection";

export const ASSISTANT_CITATION_DRAFT_HIGHLIGHT = "t3-assistant-citation-draft";
export const ASSISTANT_CITATION_HOT_HIGHLIGHT = "t3-assistant-citation-hot";
export const ASSISTANT_CITATION_HIGHLIGHT = "t3-assistant-citation";
export const ASSISTANT_CITATION_COMMENT_HIGHLIGHT = "t3-assistant-citation-comment";

// The comment editor's highlight keeps the default priority 0, so it paints between these.
const DRAFT_PRIORITY = -1;
const HOT_PRIORITY = 2;

/** Set on the body: a pop-out mirrors the main window's root attributes. */
const COMMENT_HIGHLIGHT_ATTRIBUTE = "data-citation-comment-highlights";
const ownedHighlights = new WeakMap<
  Document,
  Map<string, { highlight: Highlight; references: number; ranges: Map<Range, number> }>
>();

function acquireHighlight(document: Document, name: string, priority: number) {
  const view = document.defaultView as (Window & typeof globalThis) | null;
  const registry = view?.CSS?.highlights;
  if (!registry || !view?.Highlight) return null;
  let highlights = ownedHighlights.get(document);
  if (!highlights) {
    highlights = new Map();
    ownedHighlights.set(document, highlights);
  }
  let entry = highlights.get(name);
  if (!entry) {
    const highlight = new view.Highlight();
    highlight.priority = priority;
    registry.set(name, highlight);
    entry = { highlight, references: 0, ranges: new Map() };
    highlights.set(name, entry);
    if (name === ASSISTANT_CITATION_COMMENT_HIGHLIGHT) {
      document.body.setAttribute(COMMENT_HIGHLIGHT_ATTRIBUTE, "");
    }
  }
  entry.references += 1;
  return {
    ...entry,
    release: () => {
      entry.references -= 1;
      if (entry.references > 0) return;
      if (registry.get(name) === entry.highlight) registry.delete(name);
      highlights.delete(name);
      if (name === ASSISTANT_CITATION_COMMENT_HIGHLIGHT) {
        document.body.removeAttribute(COMMENT_HIGHLIGHT_ATTRIBUTE);
      }
    },
  };
}

function sameBoundaries(first: Range, second: Range): boolean {
  return (
    first.startContainer === second.startContainer &&
    first.startOffset === second.startOffset &&
    first.endContainer === second.endContainer &&
    first.endOffset === second.endOffset
  );
}

export function retainAssistantCitationRange(
  document: Document,
  name:
    | typeof ASSISTANT_CITATION_HIGHLIGHT
    | typeof ASSISTANT_CITATION_COMMENT_HIGHLIGHT
    | typeof ASSISTANT_CITATION_HOT_HIGHLIGHT,
  range: Range,
): () => void {
  const entry = acquireHighlight(
    document,
    name,
    name === ASSISTANT_CITATION_HOT_HIGHLIGHT ? HOT_PRIORITY : 0,
  );
  if (!entry) return () => {};
  const paint =
    [...entry.ranges.keys()].find((candidate) => sameBoundaries(candidate, range)) ?? range;
  const count = entry.ranges.get(paint) ?? 0;
  if (count === 0) entry.highlight.add(paint);
  entry.ranges.set(paint, count + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = entry.ranges.get(paint)!;
    if (count === 1) {
      entry.ranges.delete(paint);
      entry.highlight.delete(paint);
    } else {
      entry.ranges.set(paint, count - 1);
    }
    entry.release();
  };
}

interface HighlightLike<TRange> {
  add(range: TRange): void;
  delete(range: TRange): void;
  readonly size: number;
}

interface CitationHighlightHost<TSource, TRange> {
  /** Creates and registers a named highlight, or returns null without the Highlight API. */
  readonly createHighlight: (name: string, priority: number) => HighlightLike<TRange> | null;
  readonly removeHighlight: (name: string) => void;
  readonly findSource: (citation: AssistantCitation) => TSource | null;
  readonly resolveRange: (source: TSource, citation: AssistantCitation) => TRange | null;
  readonly isAnchored: (source: TSource, range: TRange) => boolean;
  readonly contains: (source: TSource, node: unknown) => boolean;
  readonly observe: (onMutations: (targets: ReadonlyArray<unknown>) => void) => () => void;
}

interface Entry<TSource, TRange> {
  readonly key: string;
  readonly citation: AssistantCitation;
  count: number;
  /** Kept without a range too, so an unresolvable quote is not re-read until its source changes. */
  source: TSource | null;
  range: TRange | null;
}

function quoteKey(citation: AssistantCitation): string {
  const { comment: _comment, ...quote } = citation;
  return serializeAssistantCitation(quote);
}

/** Paints the passages of retained citations, re-anchoring them as their messages remount. */
export function createAssistantCitationHighlights<TSource, TRange>(
  host: CitationHighlightHost<TSource, TRange>,
) {
  const entries = new Map<string, Entry<TSource, TRange>>();
  let draft: HighlightLike<TRange> | null = null;
  let hot: HighlightLike<TRange> | null = null;
  let hotKey: string | null = null;
  let hotRange: TRange | null = null;
  let stopObserving: (() => void) | null = null;

  const paintHot = () => {
    const next = hotKey === null ? null : (entries.get(hotKey)?.range ?? null);
    if (next === hotRange) return;
    if (hotRange !== null) hot?.delete(hotRange);
    hotRange = next;
    if (next !== null) hot?.add(next);
  };

  const setRange = (entry: Entry<TSource, TRange>, range: TRange | null) => {
    if (entry.range === range) return;
    if (entry.range !== null) draft?.delete(entry.range);
    entry.range = range;
    if (range !== null) draft?.add(range);
    if (hotKey === entry.key) paintHot();
  };

  const anchor = (entry: Entry<TSource, TRange>, source: TSource | null) => {
    entry.source = source;
    setRange(entry, source === null ? null : host.resolveRange(source, entry.citation));
  };

  const onMutations = (targets: ReadonlyArray<unknown>) => {
    for (const entry of entries.values()) {
      const { source, range } = entry;
      const touched = source !== null && targets.some((target) => host.contains(source, target));
      if (source !== null && range !== null && host.isAnchored(source, range)) {
        if (touched) anchor(entry, source);
        continue;
      }
      const found = host.findSource(entry.citation);
      if (found !== null && found === source && range === null && !touched) continue;
      anchor(entry, found);
    }
  };

  const start = () => {
    draft = host.createHighlight(ASSISTANT_CITATION_DRAFT_HIGHLIGHT, DRAFT_PRIORITY);
    if (draft === null) return;
    hot = host.createHighlight(ASSISTANT_CITATION_HOT_HIGHLIGHT, HOT_PRIORITY);
    stopObserving = host.observe(onMutations);
  };

  const stop = () => {
    stopObserving?.();
    stopObserving = null;
    if (draft !== null) host.removeHighlight(ASSISTANT_CITATION_DRAFT_HIGHLIGHT);
    if (hotRange !== null) hot?.delete(hotRange);
    if (hot !== null) host.removeHighlight(ASSISTANT_CITATION_HOT_HIGHLIGHT);
    draft = null;
    hot = null;
    hotKey = null;
    hotRange = null;
  };

  const release = (key: string) => {
    const entry = entries.get(key);
    if (!entry) return;
    entry.count -= 1;
    if (entry.count > 0) return;
    entries.delete(key);
    if (entries.size === 0) {
      stop();
      return;
    }
    setRange(entry, null);
    if (hotKey === key) {
      hotKey = null;
      paintHot();
    }
  };

  return {
    retain(citation: AssistantCitation): () => void {
      const key = quoteKey(citation);
      let entry = entries.get(key);
      if (!entry) {
        if (entries.size === 0) start();
        entry = { key, citation, count: 0, source: null, range: null };
        entries.set(key, entry);
        if (draft !== null) anchor(entry, host.findSource(citation));
      }
      entry.count += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        release(key);
      };
    },
    setHot(citation: AssistantCitation | null): void {
      const key = citation === null ? null : quoteKey(citation);
      hotKey = key !== null && entries.has(key) ? key : null;
      paintHot();
    },
  };
}

function findSource(citation: AssistantCitation): HTMLElement | null {
  const selector = [
    `[data-assistant-citation-source="${CSS.escape(citation.messageId)}"]`,
    `[data-assistant-citation-environment="${CSS.escape(citation.environmentId)}"]`,
    `[data-assistant-citation-thread="${CSS.escape(citation.threadId)}"]`,
  ].join("");
  for (const source of document.querySelectorAll<HTMLElement>(selector)) {
    if (source.closest("[data-assistant-citation-viewport]")) return source;
  }
  return null;
}

type MutationListener = (targets: ReadonlyArray<Node>) => void;

const documentObservers = new WeakMap<
  Document,
  { listeners: Set<MutationListener>; stop: () => void }
>();

function observeDocument(document: Document, onMutations: MutationListener): () => void {
  const view = document.defaultView;
  if (!view) return () => {};
  let observation = documentObservers.get(document);
  if (!observation) {
    const listeners = new Set<MutationListener>();
    const targets = new Set<Node>();
    let frame: number | null = null;
    const observer = new MutationObserver((records) => {
      for (const { target } of records) targets.add(target);
      frame ??= view.requestAnimationFrame(() => {
        frame = null;
        const batch = [...targets];
        targets.clear();
        for (const listener of listeners) listener(batch);
      });
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    observation = {
      listeners,
      stop: () => {
        observer.disconnect();
        if (frame !== null) view.cancelAnimationFrame(frame);
        documentObservers.delete(document);
      },
    };
    documentObservers.set(document, observation);
  }
  observation.listeners.add(onMutations);
  return () => {
    if (!observation.listeners.delete(onMutations)) return;
    if (observation.listeners.size === 0) observation.stop();
  };
}

export function observeAssistantCitationSourceMutations(source: HTMLElement, update: () => void) {
  return observeDocument(source.ownerDocument, (targets) => {
    if (targets.some((target) => source.contains(target))) update();
  });
}

const browserHighlights = new Map<string, () => void>();

/** The app's instance over `document` and `CSS.highlights`, with frame-coalesced mutations. */
export const assistantCitationHighlights = createAssistantCitationHighlights<HTMLElement, Range>({
  createHighlight: (name, priority) => {
    const entry = acquireHighlight(document, name, priority);
    if (!entry) return null;
    browserHighlights.set(name, entry.release);
    return entry.highlight;
  },
  removeHighlight: (name) => {
    browserHighlights.get(name)?.();
    browserHighlights.delete(name);
  },
  findSource,
  resolveRange: resolveAssistantCitationRange,
  isAnchored: (source, range) =>
    source.isConnected &&
    !range.collapsed &&
    source.contains(range.startContainer) &&
    source.contains(range.endContainer),
  contains: (source, node) => node instanceof Node && source.contains(node),
  observe: (onMutations) => observeDocument(document, onMutations),
});
