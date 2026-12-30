import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { use, useLayoutEffect, useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";

import type { MapController, MapLine } from "./mapCanvas.logic";
import type { MapView } from "./mapView";

const LAYER = { "aria-hidden": true, width: 1, height: 1, fill: "none" } as const;
const LAYER_CLASS = "pointer-events-none absolute top-0 left-0 overflow-visible";
const LINE_CLASS = cn(
  "stroke-2 transition-opacity duration-150 ease-out motion-reduce:transition-none",
  "group-data-pointing/map:opacity-30 group-data-pointing/map:data-lit:opacity-100 data-lit:stroke-3",
);

/** Lines that share an end merge there, so they share a group and never outline each other. */
function groupByEnd(lines: ReadonlyArray<MapLine>) {
  let groups: Array<{ readonly ends: Array<string>; readonly lines: Array<MapLine> }> = [];
  for (const line of lines) {
    const ends = [`${line.x1} ${line.y1}`, `${line.x2} ${line.y2}`];
    const met = groups.filter((group) => ends.some((end) => group.ends.includes(end)));
    groups = groups.filter((group) => !met.includes(group));
    groups.push({
      ends: [...ends, ...met.flatMap((group) => group.ends)],
      lines: [...met.flatMap((group) => group.lines), line],
    });
  }
  return groups.map((group) => group.lines);
}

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
        {groupByEnd(lines).map((group) => (
          <g key={group[0]!.id}>
            {/* Makes a crossing read as one line over another. It would cut a lit line. */}
            {group.map((line) => (
              <path
                key={line.id}
                data-map-outline-id={line.id}
                d={line.d}
                className="stroke-6 stroke-background group-data-pointing/map:hidden"
              />
            ))}
            {group.map((line) => (
              <g key={line.id} data-map-line-id={line.id} className={cn(LINE_CLASS, line.tone)}>
                <path d={line.d} stroke="currentColor" strokeLinecap="round" />
              </g>
            ))}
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
