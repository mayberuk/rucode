import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { MapColumn } from "@t3tools/client-runtime/state/live-map";
import { useGT } from "gt-react";
import { MaximizeIcon, MinusIcon, PlusIcon } from "lucide-react";
import { createContext, memo, use, useId, useLayoutEffect, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";

import { createMapController, type MapController } from "./mapCanvas.logic";
import { MAP_TARGET, MapMeasureContext, type MapCard } from "./mapCard";
import { MapLines } from "./MapLines";
import { MAP_COLUMNS, type MapView } from "./mapView";

const PHONE_COLUMNS: ReadonlyArray<MapColumn> = ["chief", "talk", "coordinators"];
const COLUMN_CLASS: Record<MapColumn, string> = {
  talk: "relative z-1 w-90",
  // Set down from the titles so its lines fan out to both sides.
  chief: "relative z-1 w-50 pt-23",
  coordinators: "relative z-1 w-110",
};
// The same dotted ground as the other canvases.
const DOTS = {
  backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
  backgroundSize: "24px 24px",
};
const DIM_CLASS = cn(
  "transition-opacity duration-150 ease-out motion-reduce:transition-none",
  "group-data-pointing/map:opacity-50 group-data-pointing/map:data-lit:opacity-100",
);
const FRAME_CLASS = cn("relative rounded-xl border bg-card p-1", DIM_CLASS);

const MapContext = createContext<{
  readonly view: MapView;
  readonly cards: Readonly<Record<string, MapCard>>;
  readonly controller: MapController;
} | null>(null);

function MapList({ listKey, nested }: { readonly listKey: string; readonly nested: boolean }) {
  const { view, controller } = use(MapContext)!;
  const { observeCard } = controller;
  const fold = useAtomValue(view.shown(listKey));
  const setOpened = useAtomSet(view.opened(listKey));
  const gt = useGT();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Lines end at measured rows, which can trade places without changing size.
  useLayoutEffect(() => {
    controller.schedule();
  });
  if (fold.shown.length === 0 && fold.hidden === 0) return null;
  return (
    <ul
      className={nested ? "flex flex-col gap-0.5 pt-0.5" : "flex flex-col gap-3.5 max-sm:gap-2.5"}
    >
      {fold.shown.map((id) => (
        <MapItem key={id} id={id} nested={nested} />
      ))}
      {fold.hidden > 0 || fold.opened ? (
        <li
          ref={observeCard}
          data-map-fold={listKey}
          data-map-frame={nested ? undefined : `fold:${listKey}`}
          className={nested ? undefined : DIM_CLASS}
        >
          <Button
            {...MAP_TARGET}
            variant="ghost-muted"
            size="sm-touch"
            className="w-full justify-start"
            onClick={() => setOpened(!fold.opened)}
          >
            {fold.opened ? gt`Show fewer` : gt`${{ count: fold.hidden }} more`}
          </Button>
        </li>
      ) : null}
    </ul>
  );
}

const MapItem = memo(function MapItem({
  id,
  nested,
}: {
  readonly id: string;
  readonly nested: boolean;
}) {
  const { view, cards, controller } = use(MapContext)!;
  const { observeCard } = controller;
  const node = useAtomValue(view.node(id));
  const Card = node ? cards[node.kind]?.Card : undefined;
  return (
    <li
      ref={observeCard}
      data-map-node={id}
      data-map-frame={nested ? undefined : id}
      className={nested ? undefined : FRAME_CLASS}
    >
      {node && Card ? (
        <Card id={id} node={node} nested={nested}>
          <MapList listKey={id} nested />
        </Card>
      ) : null}
    </li>
  );
});

function MapColumnSection({
  column,
  title,
  phone,
}: {
  readonly column: MapColumn;
  readonly title: string;
  readonly phone: boolean;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className={phone ? undefined : COLUMN_CLASS[column]}>
      <h2
        id={titleId}
        className={
          column === "chief" ? "sr-only" : "px-3 pb-2.5 font-medium text-muted-foreground text-xs"
        }
      >
        {title}
      </h2>
      <MapList listKey={column} nested={false} />
    </section>
  );
}

export function MapCanvas({
  view,
  cards,
  titles,
  footer,
}: {
  /** From `mapView`; keep one per map. */
  readonly view: MapView;
  /** By node kind. Keep the record the same between renders. */
  readonly cards: Readonly<Record<string, MapCard>>;
  /** Already translated. The middle column's is read to screen readers only. */
  readonly titles: Readonly<Record<MapColumn, string>>;
  /** Shown in the bar under the map, before the zoom buttons. */
  readonly footer?: ReactNode;
}) {
  const gt = useGT();
  const phone = useMediaQuery("max-sm");
  const columns = useAtomValue(view.columns);
  const [controller] = useState(createMapController);
  const { attachScroll, attachSizer, attachScene } = controller;
  const sections = (phone ? PHONE_COLUMNS : MAP_COLUMNS)
    .filter((column) => columns[column].length > 0)
    .map((column) => (
      <MapColumnSection key={column} column={column} title={titles[column]} phone={phone} />
    ));
  const events = {
    onKeyDown: controller.keyDown,
    onFocus: (event: { readonly target: Element }) => controller.focus(event.target),
    onBlur: controller.blur,
  };
  return (
    <MapContext value={{ view, cards, controller }}>
      <MapMeasureContext value={controller.schedule}>
        <div className="flex min-h-0 flex-1 flex-col pb-safe">
          <div
            ref={attachScroll}
            {...events}
            className={cn(
              "min-h-0 flex-1 scrollbar-gutter-both",
              phone ? "overflow-y-auto" : "overflow-auto",
            )}
          >
            {phone ? (
              <div className="flex flex-col gap-5 p-3">{sections}</div>
            ) : (
              <div className="flex min-h-full min-w-max p-6" style={DOTS}>
                <div ref={attachSizer} className="relative m-auto">
                  <div
                    ref={attachScene}
                    onPointerOver={(event) => controller.point(event.target)}
                    onPointerLeave={() => controller.point(null)}
                    className="group/map absolute top-0 left-0 flex w-max origin-top-left items-start gap-27.5"
                  >
                    <MapLines view={view} controller={controller} />
                    {sections}
                  </div>
                </div>
              </div>
            )}
          </div>
          {phone && !footer ? null : (
            <div className="flex min-h-10 shrink-0 items-center gap-4 border-border border-t px-4 text-muted-foreground text-xs">
              {footer}
              {phone ? null : (
                <span className="ms-auto flex items-center gap-1">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Zoom out`}
                    onClick={controller.zoomOut}
                  >
                    <MinusIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Zoom in`}
                    onClick={controller.zoomIn}
                  >
                    <PlusIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Fit`}
                    onClick={controller.fit}
                  >
                    <MaximizeIcon />
                  </Button>
                </span>
              )}
            </div>
          )}
        </div>
      </MapMeasureContext>
    </MapContext>
  );
}
