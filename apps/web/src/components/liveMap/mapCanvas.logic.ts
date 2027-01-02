import { nextFleetNode, type FleetDirection } from "@t3tools/client-runtime/environments-map";
import { besideKey, type MapLink, type MapNode } from "@t3tools/client-runtime/state/live-map";

import { canvasCurve } from "~/components/settings/accountsCanvas.logic";
import { observeResize } from "~/lib/observeResize";

const MIN_SCALE = 0.3;
const MAX_SCALE = 2;
const FIT_MAX_SCALE = 1.15;
const ZOOM_STEP = 1.2;
/** The height of a helper column's title, and the least space between two chats' helpers. */
const HELPERS_TITLE = 28;
const HELPERS_GAP = 14;
/** The scene's padding inside the scrolling box, matching its `p-6`. */
const MARGIN = 24;

export interface MapLine {
  readonly id: string;
  readonly d: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  /** Only follows, where the other lines give work. */
  readonly follows: boolean;
  readonly machines: readonly [string | undefined, string | undefined];
  /** The frames the two ends sit in, which light up with the line. */
  readonly from: string;
  readonly to: string;
}

type MapLookup = (id: string) => Pick<MapNode, "parent" | "column" | "beside" | "machine"> | null;

const NO_LINES: ReadonlyArray<MapLine> = [];
const DIRECTIONS: Partial<Record<string, FleetDirection>> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

const clamp = (value: number, max: number) => Math.max(MIN_SCALE, Math.min(max, value));
const round = (value: number) => Math.round(value * 10) / 10;

interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/**
 * Each group as near its owner's row as the others allow, in the owners' order, so that no two
 * lines cross.
 */
function settle(groups: ReadonlyArray<{ readonly want: number; readonly height: number }>) {
  const blocks: Array<{ sum: number; count: number }> = [];
  const offsets: Array<number> = [];
  let before = 0;
  for (const { want, height } of groups) {
    offsets.push(before);
    let block = { sum: want - before, count: 1 };
    before += height + HELPERS_GAP;
    for (;;) {
      const above = blocks.at(-1);
      if (above === undefined || above.sum / above.count <= block.sum / block.count) break;
      blocks.pop();
      block = { sum: above.sum + block.sum, count: above.count + block.count };
    }
    blocks.push(block);
  }
  return blocks
    .flatMap(({ sum, count }) => Array.from({ length: count }, () => sum / count))
    .map((top, index) => Math.round(Math.max(HELPERS_TITLE, top) + offsets[index]!));
}

function settleHelpers(scene: HTMLElement, scale: number) {
  for (const column of scene.querySelectorAll("[data-map-helpers]")) {
    const origin = column.getBoundingClientRect().top;
    const groups = Array.from(
      column.querySelectorAll<HTMLElement>("[data-map-beside]"),
      (element) => {
        const owner = element.getAttribute("data-map-beside")!;
        const row = scene
          .querySelector(`[data-map-anchor="in:${CSS.escape(owner)}"]`)
          ?.getBoundingClientRect();
        const height = element.offsetHeight;
        const middle = row === undefined ? 0 : (row.top + row.height / 2 - origin) / scale;
        return { element, height, want: middle - height / 2 };
      },
    );
    let end = HELPERS_TITLE;
    settle(groups).forEach((top, index) => {
      const { element, height } = groups[index]!;
      const margin = `${top - end}px`;
      if (element.style.marginTop !== margin) element.style.marginTop = margin;
      end = top + height;
    });
  }
}

function measureLines(
  scene: HTMLElement,
  scale: number,
  links: ReadonlyArray<MapLink>,
  lookup: MapLookup,
): ReadonlyArray<MapLine> {
  const index = (name: string) =>
    new Map(
      Array.from(scene.querySelectorAll<HTMLElement>(`[${name}]`), (element) => [
        element.getAttribute(name)!,
        element,
      ]),
    );
  const nodes = index("data-map-node");
  const anchors = index("data-map-anchor");
  const folds = index("data-map-fold");
  // A node that is not drawn is behind its own fold row, or inside a node that is.
  const standIn = (id: string): HTMLElement | null => {
    const drawn = nodes.get(id);
    if (drawn) return drawn;
    const node = lookup(id);
    if (!node) return null;
    if (node.beside !== undefined) return folds.get(besideKey(node.beside)) ?? null;
    return (
      folds.get(node.parent ?? node.column) ?? (node.parent === null ? null : standIn(node.parent))
    );
  };
  const origin = scene.getBoundingClientRect();
  const boxOf = (element: Element): Box => {
    const box = element.getBoundingClientRect();
    return {
      left: round((box.left - origin.left) / scale),
      right: round((box.right - origin.left) / scale),
      top: round((box.top - origin.top) / scale),
      bottom: round((box.bottom - origin.top) / scale),
    };
  };
  const place = (anchor: HTMLElement | undefined, id: string) => {
    const element = anchor ?? standIn(id);
    if (!element) return null;
    const frame = element.closest<HTMLElement>("[data-map-frame]") ?? element;
    const box = boxOf(frame);
    const row = element.getBoundingClientRect();
    return {
      element,
      frame: frame.getAttribute("data-map-frame") ?? "",
      left: box.left,
      right: box.right,
      bottom: box.bottom,
      y: round((row.top + row.height / 2 - origin.top) / scale),
    };
  };
  const drawn = new Set<string>();
  return links.flatMap((link) => {
    const from = place(
      anchors.get(`out:${link.id}`) ??
        anchors.get(`out:${link.from}`) ??
        anchors.get(`in:${link.from}`),
      link.from,
    );
    const to = place(anchors.get(`in:${link.to}`), link.to);
    if (!from || !to || from.element === to.element) return [];
    const shift = to.left + to.right - from.left - from.right;
    // Chief stands on top: its lines leave as one, drop through the gap and split off sideways.
    const top = lookup(link.from)?.column === "chief";
    const x1 = top ? round((from.left + from.right) / 2) : shift < -1 ? from.left : from.right;
    const y1 = top ? from.bottom : from.y;
    const x2 = top ? (shift < 0 ? to.right : to.left) : shift > 1 ? to.left : to.right;
    const d = top
      ? `M${x1} ${y1}C${x1} ${round(y1 + (to.y - y1) * 0.6)} ${x1} ${to.y} ${x2} ${to.y}`
      : Math.abs(shift) > 1
        ? canvasCurve(x1, y1, x2, to.y)
        : // Both ends are in one column: bow out beside it rather than cross the cards.
          `M${x1} ${y1}C${x1 + 40} ${y1} ${x2 + 40} ${to.y} ${x2} ${to.y}`;
    // Every helper behind one fold row would draw the same line again.
    if (drawn.has(d)) return [];
    drawn.add(d);
    return [
      {
        id: link.id,
        d,
        x1,
        y1,
        x2,
        y2: to.y,
        follows: link.to.startsWith("chat:"),
        machines: [lookup(link.from)?.machine, lookup(link.to)?.machine] as const,
        from: from.frame,
        to: to.frame,
      },
    ];
  });
}

const sameLines = (left: ReadonlyArray<MapLine>, right: ReadonlyArray<MapLine>) =>
  left.length === right.length &&
  left.every((line, index) => {
    const other = right[index]!;
    return (
      line.id === other.id &&
      line.d === other.d &&
      line.follows === other.follows &&
      line.machines.every((machine, end) => machine === other.machines[end]) &&
      line.from === other.from &&
      line.to === other.to
    );
  });

const frameOf = (target: EventTarget | null) =>
  target instanceof Element
    ? (target.closest("[data-map-frame]")?.getAttribute("data-map-frame") ?? null)
    : null;

/**
 * Everything that moves without a React render: the zoom, the lines' measurements, what pointing
 * lights up and which card holds the tab stop.
 */
export function createMapController() {
  let scroll: HTMLElement | null = null;
  let sizer: HTMLElement | null = null;
  let scene: HTMLElement | null = null;
  let scale = 1;
  let zoomed = false;
  let frame = 0;
  let links: ReadonlyArray<MapLink> = [];
  let lookup: MapLookup = () => null;
  let lines = NO_LINES;
  let pointed: string | null = null;
  let focused: string | null = null;
  let tabStop: HTMLElement | null = null;
  const listeners = new Set<() => void>();

  const applyScale = () => {
    if (!scene || !sizer) return;
    scene.style.transform = `scale(${scale})`;
    sizer.style.width = `${scene.offsetWidth * scale}px`;
    sizer.style.height = `${scene.offsetHeight * scale}px`;
  };
  // To the width only: fitting a tall map to the height would make it unreadable.
  const refit = () => {
    if (!zoomed && scroll && scene && scene.offsetWidth > 0) {
      scale = clamp((scroll.clientWidth - MARGIN * 2) / scene.offsetWidth, FIT_MAX_SCALE);
    }
    applyScale();
  };
  const targets = () =>
    Array.from(scroll?.querySelectorAll<HTMLElement>("[data-map-target]") ?? []);
  const setTabStop = (element: HTMLElement) => {
    if (tabStop && tabStop !== element) tabStop.tabIndex = -1;
    tabStop = element;
    // Writing the same value again still counts as a change to the card.
    if (element.getAttribute("tabindex") !== "0") element.tabIndex = 0;
  };
  const relight = () => {
    if (!scene) return;
    const frames = Array.from(scene.querySelectorAll("[data-map-frame]"), (element) => ({
      element,
      id: element.getAttribute("data-map-frame")!,
    }));
    const wanted = pointed ?? focused;
    const on = frames.some((entry) => entry.id === wanted) ? wanted : null;
    const touching = lines.filter((line) => line.from === on || line.to === on);
    const litFrames = new Set([on, ...touching.flatMap((line) => [line.from, line.to])]);
    const litLines = new Set(touching.map((line) => line.id));
    scene.toggleAttribute("data-pointing", on !== null);
    for (const entry of frames) {
      entry.element.toggleAttribute("data-lit", on !== null && litFrames.has(entry.id));
    }
    for (const element of scene.querySelectorAll("[data-map-line-id]")) {
      element.toggleAttribute("data-lit", litLines.has(element.getAttribute("data-map-line-id")!));
    }
  };
  const measure = () => {
    frame = 0;
    if (!scroll) return;
    if (scene) settleHelpers(scene, scale);
    refit();
    const next = scene ? measureLines(scene, scale, links, lookup) : NO_LINES;
    if (!sameLines(lines, next)) {
      lines = next;
      for (const listener of listeners) listener();
    }
    const stop = tabStop && scroll.contains(tabStop) ? tabStop : targets()[0];
    if (stop) setTabStop(stop);
    relight();
  };
  const schedule = () => {
    frame ||= requestAnimationFrame(measure);
  };

  const zoom = (factor: number, anchor?: { x: number; y: number }) => {
    if (!scroll || !sizer) return;
    const box = scroll.getBoundingClientRect();
    const at = anchor ?? { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    const before = sizer.getBoundingClientRect();
    const x = (at.x - before.left) / scale;
    const y = (at.y - before.top) / scale;
    zoomed = true;
    scale = clamp(scale * factor, MAX_SCALE);
    applyScale();
    const after = sizer.getBoundingClientRect();
    scroll.scrollBy(after.left + x * scale - at.x, after.top + y * scale - at.y);
  };
  const zoomIn = () => zoom(ZOOM_STEP);
  const zoomOut = () => zoom(1 / ZOOM_STEP);
  const fit = () => {
    zoomed = false;
    refit();
  };
  const wheel = (event: WheelEvent) => {
    // A plain wheel and two fingers stay the scrolling box's.
    if (!sizer || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    zoom(Math.exp(-event.deltaY * 0.01), { x: event.clientX, y: event.clientY });
  };

  return {
    schedule,
    zoomIn,
    zoomOut,
    fit,
    relight,
    lines: () => lines,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    setLinks(next: ReadonlyArray<MapLink>, find: MapLookup) {
      links = next;
      lookup = find;
      schedule();
    },
    attachScroll(element: HTMLElement | null) {
      if (!element) return;
      scroll = element;
      element.addEventListener("wheel", wheel, { passive: false });
      const stop = observeResize(element, schedule);
      refit();
      schedule();
      return () => {
        stop();
        element.removeEventListener("wheel", wheel);
        cancelAnimationFrame(frame);
        frame = 0;
        scroll = null;
      };
    },
    attachSizer(element: HTMLElement | null) {
      sizer = element;
    },
    attachScene(element: HTMLElement | null) {
      if (!element) return;
      scene = element;
      const stop = observeResize(element, schedule);
      return () => {
        stop();
        scene = null;
      };
    },
    /** A card that changes size, arrives or leaves moves the line ends below it. */
    observeCard(element: HTMLElement | null) {
      if (!element) return;
      const stop = observeResize(element, schedule);
      return () => {
        stop();
        schedule();
      };
    },
    point(target: EventTarget | null) {
      const next = frameOf(target);
      if (next === pointed) return;
      pointed = next;
      relight();
    },
    focus(target: Element) {
      const card = target.closest<HTMLElement>("[data-map-target]");
      if (card) setTabStop(card);
      focused = target.matches(":focus-visible") ? frameOf(target) : null;
      // The keyboard takes over from a pointer left resting on another card.
      if (focused !== null) pointed = null;
      relight();
    },
    blur() {
      focused = null;
      relight();
    },
    keyDown(event: {
      readonly key: string;
      readonly target: EventTarget;
      readonly altKey: boolean;
      readonly ctrlKey: boolean;
      readonly metaKey: boolean;
      preventDefault: () => void;
    }) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const zoomKey =
        event.key === "+" || event.key === "="
          ? zoomIn
          : event.key === "-"
            ? zoomOut
            : event.key === "0"
              ? fit
              : null;
      if (zoomKey && sizer) {
        event.preventDefault();
        zoomKey();
        return;
      }
      const cards = targets();
      const from = cards.indexOf(event.target as HTMLElement);
      const direction = DIRECTIONS[event.key];
      if (from < 0 || !(direction || event.key === "Home" || event.key === "End")) return;
      event.preventDefault();
      const to = direction
        ? nextFleetNode(
            new Map(cards.map((card, at) => [String(at), card.getBoundingClientRect()])),
            String(from),
            direction,
          )
        : event.key === "Home"
          ? 0
          : cards.length - 1;
      if (to === null) return;
      const next = cards[Number(to)]!;
      setTabStop(next);
      next.focus({ preventScroll: true });
      next.scrollIntoView({ block: "nearest", inline: "nearest" });
    },
  };
}

export type MapController = ReturnType<typeof createMapController>;
