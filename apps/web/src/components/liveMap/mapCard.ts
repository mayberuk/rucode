import type { MapNode } from "@t3tools/client-runtime/state/live-map";
import { createContext, use, type ComponentType, type ReactNode } from "react";

export interface MapCardProps {
  readonly id: string;
  readonly node: MapNode;
  /** Drawn inside another node's card. A top-level card gets its frame from the canvas. */
  readonly nested: boolean;
  /** The list of the nodes drawn inside this one. Renders nothing while there are none. */
  readonly children: ReactNode;
}

export interface MapCard {
  readonly Card: ComponentType<MapCardProps>;
  /** The icon and name another row shows for "followed by". */
  readonly Badge?: ComponentType<{ readonly id: string }>;
  /** Its line in the opened "N done" row. A kind that is never done has none. */
  readonly Done?: ComponentType<{ readonly id: string }>;
}

/**
 * Spread on the control a card is opened with, so the arrow keys reach it. The map is one tab
 * stop, so any other control in a card needs `tabIndex={-1}`.
 */
export const MAP_TARGET = { "data-map-target": true, tabIndex: -1 } as const;

export const MAP_ROW_CLASS =
  "flex w-full min-w-0 items-center gap-2.5 rounded-lg px-3 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

export const MAP_FADE_CLASS =
  "transition-opacity duration-150 ease-out motion-reduce:transition-none";
/** On what runs on another machine than the picked one. */
export const MAP_AWAY_CLASS = "opacity-35";

export const MapMeasureContext = createContext<() => void>(() => {});

/**
 * Marks where a line leaves (`out`, a link or node id) or arrives (`in`, a node id). A line with no
 * `out` leaves from its node's `in`.
 */
export function useMapAnchor() {
  const measure = use(MapMeasureContext);
  return (side: "in" | "out", id: string) => ({
    // A row order can change without any card changing size.
    ref: () => {
      measure();
      return measure;
    },
    "data-map-anchor": `${side}:${id}`,
  });
}
