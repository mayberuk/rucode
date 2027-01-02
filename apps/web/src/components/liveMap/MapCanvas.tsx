import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { doneKey, type MapColumn } from "@t3tools/client-runtime/state/live-map";
import { useGT } from "gt-react";
import { ChevronDownIcon, MaximizeIcon, MinusIcon, PlusIcon } from "lucide-react";
import { createContext, memo, use, useId, useLayoutEffect, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";

import { createMapController, type MapController } from "./mapCanvas.logic";
import { TopStatusIcon } from "../sidebar/threadRunStatus";
import {
  MAP_AWAY_CLASS,
  MAP_FADE_CLASS,
  MAP_ROW_CLASS,
  MAP_TARGET,
  MapMeasureContext,
  type MapCard,
} from "./mapCard";
import { MapLines } from "./MapLines";
import { MAP_COLUMNS, type MapDone, type MapView } from "./mapView";

const PHONE_COLUMNS: ReadonlyArray<MapColumn> = ["chief", "talk", "coordinators"];
const COLUMN_CLASS: Record<MapColumn, string> = {
  chief: "relative z-1 col-span-2 col-start-2 row-start-1 justify-self-center",
  talk: "relative z-1 col-start-2 row-start-2 me-8 w-76",
  coordinators: "relative z-1 col-start-3 row-start-2 ms-8 w-76",
};
// The same dotted ground as the other canvases.
const DOTS = {
  backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
  backgroundSize: "24px 24px",
};
export const MAP_DIM_CLASS = cn(
  MAP_FADE_CLASS,
  "group-data-pointing/map:opacity-50 group-data-pointing/map:data-lit:opacity-100",
);
const FRAME_CLASS = cn("relative rounded-xl border bg-card p-1", MAP_DIM_CLASS);

const MapContext = createContext<{
  readonly view: MapView;
  readonly cards: Readonly<Record<string, MapCard>>;
  readonly controller: MapController;
} | null>(null);

function MapList({ listKey, nested }: { readonly listKey: string; readonly nested: boolean }) {
  const { view, controller } = use(MapContext)!;
  const { observeCard } = controller;
  const fold = useAtomValue(view.shown(listKey));
  const done = useAtomValue(view.done(listKey));
  const setOpened = useAtomSet(view.opened(listKey));
  const gt = useGT();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Lines end at measured rows, which can trade places without changing size.
  useLayoutEffect(() => {
    controller.schedule();
  });
  if (fold.shown.length === 0 && fold.hidden === 0 && done.ids.length === 0) return null;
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
          className={nested ? undefined : MAP_DIM_CLASS}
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
      {done.ids.length > 0 ? <MapDoneItem listKey={listKey} nested={nested} done={done} /> : null}
    </ul>
  );
}

function MapDoneItem({
  listKey,
  nested,
  done,
}: {
  readonly listKey: string;
  readonly nested: boolean;
  readonly done: MapDone;
}) {
  const { view, cards, controller } = use(MapContext)!;
  const { observeCard } = controller;
  const registry = use(RegistryContext);
  const setOpened = useAtomSet(view.opened(doneKey(listKey)));
  const gt = useGT();
  const words = (
    <>
      <span
        aria-hidden
        className="grid w-8 shrink-0 place-items-center text-success-foreground [&_svg]:size-4"
      >
        <TopStatusIcon icon="done" />
      </span>
      <span className="flex-1 tabular-nums">{gt`${{ count: done.count }} done`}</span>
    </>
  );
  const rowClass = cn(
    MAP_ROW_CLASS,
    "py-1.5 text-muted-foreground text-xs max-sm:min-h-11",
    // Its own card keeps one line's height around a target a finger can hit.
    !nested && "max-sm:-my-1",
  );
  return (
    <li
      ref={observeCard}
      data-map-frame={nested ? undefined : doneKey(listKey)}
      className={nested ? undefined : FRAME_CLASS}
    >
      <div className={cn(MAP_FADE_CLASS, done.away && MAP_AWAY_CLASS)}>
        {done.held ? (
          <div className={rowClass}>{words}</div>
        ) : (
          <button
            type="button"
            {...MAP_TARGET}
            aria-expanded={done.open}
            onClick={() => setOpened(!done.open)}
            className={cn(rowClass, "cursor-pointer hover:text-foreground")}
          >
            {words}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                !done.open && "-rotate-90 rtl:rotate-90",
              )}
            />
          </button>
        )}
      </div>
      {done.open ? (
        <ul className="pb-1 ps-10.5 pe-1">
          {done.ids.map((id) => {
            const Done = cards[registry.get(view.node(id))?.kind ?? ""]?.Done;
            return Done ? (
              <li key={id}>
                <Done id={id} />
              </li>
            ) : null;
          })}
        </ul>
      ) : null}
    </li>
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
  left,
  right,
  below,
  footer,
}: {
  /** From `mapView`; keep one per map. */
  readonly view: MapView;
  /** By node kind. Keep the record the same between renders. */
  readonly cards: Readonly<Record<string, MapCard>>;
  /** Already translated. The middle column's is read to screen readers only. */
  readonly titles: Readonly<Record<MapColumn, string>>;
  /** Stand in the outer columns, outside the cards. */
  readonly left?: ReactNode;
  readonly right?: ReactNode;
  /** Under the cards on a phone, which has no outer columns. */
  readonly below?: ReactNode;
  /** Shown in the bar under the map, before the zoom buttons. */
  readonly footer?: ReactNode;
}) {
  const gt = useGT();
  const phone = useMediaQuery("max-sm");
  const filled = useAtomValue(view.filled);
  const [controller] = useState(createMapController);
  const { attachScroll, attachSizer, attachScene } = controller;
  const sections = (phone ? PHONE_COLUMNS : MAP_COLUMNS)
    .filter((column) => filled[column])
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
              <div className="flex flex-col gap-5 p-3">
                {sections}
                {below}
              </div>
            ) : (
              <div className="flex min-h-full min-w-max p-6" style={DOTS}>
                <div ref={attachSizer} className="relative m-auto">
                  <div
                    ref={attachScene}
                    onPointerOver={(event) => controller.point(event.target)}
                    onPointerLeave={() => controller.point(null)}
                    className="group/map absolute top-0 left-0 grid w-max origin-top-left grid-cols-[auto_auto_auto_auto] items-start gap-x-14 gap-y-8"
                  >
                    <MapLines view={view} controller={controller} />
                    {left}
                    {sections}
                    {right}
                  </div>
                </div>
              </div>
            )}
          </div>
          {phone && !footer ? null : (
            <div className="flex min-h-10 shrink-0 items-center gap-4 border-border border-t px-4 text-muted-foreground text-xs max-sm:px-3">
              <div className="min-w-0 overflow-x-auto">{footer}</div>
              {phone ? null : (
                <span className="ms-auto flex shrink-0 items-center gap-1">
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
