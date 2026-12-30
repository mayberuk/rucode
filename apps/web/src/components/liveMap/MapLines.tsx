import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { use, useLayoutEffect, useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";

import type { MapController } from "./mapCanvas.logic";
import type { MapView } from "./mapView";

const LAYER = { "aria-hidden": true, width: 1, height: 1, fill: "none" } as const;
const LAYER_CLASS = "pointer-events-none absolute top-0 left-0 overflow-visible";
const LINE_CLASS = cn(
  "stroke-2 transition-opacity duration-150 ease-out motion-reduce:transition-none",
  "group-data-pointing/map:opacity-30 group-data-pointing/map:data-lit:opacity-100 data-lit:stroke-3",
);

export function MapLines({
  view,
  controller,
}: {
  readonly view: MapView;
  readonly controller: MapController;
}) {
  const links = useAtomValue(view.links);
  const registry = use(RegistryContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The measurement runs outside React and needs the links and a node lookup.
  useLayoutEffect(() => {
    controller.setLinks(links, (id) => registry.get(view.node(id)));
  }, [controller, links, registry, view]);
  const lines = useSyncExternalStore(controller.subscribe, controller.lines);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A line drawn while a card is pointed at needs its lit mark, set on the DOM once it exists.
  useLayoutEffect(() => {
    if (lines.length > 0) controller.relight();
  }, [controller, lines]);
  // Lines pass behind the cards and their end dots sit on top, so no line crosses a card's words.
  return (
    <>
      <svg {...LAYER} className={LAYER_CLASS}>
        {lines.map((line) => (
          <g key={line.id} data-map-line-id={line.id} className={cn(LINE_CLASS, line.tone)}>
            <path d={line.d} stroke="currentColor" strokeLinecap="round" />
          </g>
        ))}
      </svg>
      <svg {...LAYER} className={cn(LAYER_CLASS, "z-10")}>
        {lines.map((line) => (
          <g key={line.id} data-map-dot-id={line.id} className={cn(LINE_CLASS, line.tone)}>
            <circle cx={line.x1} cy={line.y1} r={4} fill="currentColor" />
            <circle cx={line.x2} cy={line.y2} r={4} fill="currentColor" />
          </g>
        ))}
      </svg>
    </>
  );
}
