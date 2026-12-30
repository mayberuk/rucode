import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { use, useLayoutEffect, useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";

import type { MapController } from "./mapCanvas.logic";
import type { MapView } from "./mapView";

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
  return (
    <svg
      aria-hidden
      width={1}
      height={1}
      fill="none"
      className="pointer-events-none absolute top-0 left-0 z-10 overflow-visible"
    >
      {lines.map((line) => (
        <g
          key={line.id}
          // A line drawn while a card is pointed at needs its lit mark too.
          ref={controller.relight}
          data-map-line-id={line.id}
          strokeWidth={2}
          className={cn(
            "transition-opacity duration-150 ease-out motion-reduce:transition-none",
            "group-data-pointing/map:opacity-30 group-data-pointing/map:data-lit:opacity-100 data-lit:stroke-3",
            line.tone,
          )}
        >
          <path d={line.d} stroke="currentColor" strokeLinecap="round" />
          <circle cx={line.x1} cy={line.y1} r={4} fill="currentColor" />
          <circle cx={line.x2} cy={line.y2} r={4} fill="currentColor" />
        </g>
      ))}
    </svg>
  );
}
