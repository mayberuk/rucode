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
}

/**
 * Spread on the control a card is opened with, so the arrow keys reach it. The map is one tab
 * stop, so any other control in a card needs `tabIndex={-1}`.
 */
export const MAP_TARGET = { "data-map-target": true, tabIndex: -1 } as const;

export const MapMeasureContext = createContext<() => void>(() => {});

/**
 * Marks where a line leaves (`out`, a link or node id) or arrives (`in`, a node id). `tone` is the
 * text colour class of the line.
 */
export function useMapAnchor() {
  const measure = use(MapMeasureContext);
  return (side: "in" | "out", id: string, tone?: string) => ({
    // A colour or a row order can change without any card changing size.
    ref: () => {
      measure();
      return measure;
    },
    "data-map-anchor": `${side}:${id}`,
    "data-map-line": tone,
  });
}
