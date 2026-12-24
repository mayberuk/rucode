import { THREAD_LIST_SETTLED_PAGE_COUNT } from "@t3tools/client-runtime/state/thread-list";
import { plural, part, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { Fragment, type ReactNode, useId, useLayoutEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { CollapsibleSectionHeader } from "../../ui/collapsible-section-header";
import { sidebarCardHeightRem } from "../SidebarThreadRow";
import { useOpenShelves } from "./openShelves";

const HEADING_REM = 2;
/** The tallest thread row, with its list padding. */
const TILE_REM =
  sidebarCardHeightRem({
    middleFolds: false,
    bottomFolds: false,
    titleLine: "middle",
    reservesWrappedTitle: false,
  }) + 0.25;

interface Shelf {
  readonly count: number;
  /** The shelf's `<li>` rows, drawn only while it is open. */
  readonly children: ReactNode;
}

export interface DockedShelvesProps {
  /** The element the main list and the shelves share. Its height must not depend on either. */
  readonly container: HTMLElement | null;
  /** True when the shelves do not fit docked and belong in the main scroll area. */
  readonly onInlineChange: (inline: boolean) => void;
  readonly inProgress: Shelf;
  readonly snoozed: Shelf;
  readonly settled: {
    /** Includes the rows not yet shown. */
    readonly count: number;
    readonly today: ReadonlyArray<ReactNode>;
    readonly putAwayToday: ReadonlyArray<ReactNode>;
    readonly earlier: ReadonlyArray<ReactNode>;
    readonly hiddenCount: number;
    readonly loading: boolean;
    /** The last request for older rows failed. */
    readonly failed: boolean;
    readonly onShowMore: () => void;
  };
}

/** The In progress, Snoozed and Settled headings above the sidebar footer. */
export function DockedShelves({
  container,
  onInlineChange,
  inProgress,
  snoozed,
  settled,
}: DockedShelvesProps) {
  const gt = useGT();
  const idPrefix = useId();
  const [openIds, setOpenIds] = useOpenShelves();
  const [inline, setInline] = useState(false);

  const settledGroups = [
    { id: "today", label: gt`Today`, rows: settled.today },
    { id: "put-away-today", label: gt`Put away today`, rows: settled.putAwayToday },
    { id: "earlier", label: gt`Earlier`, rows: settled.earlier },
  ];
  const pageCount = Math.min(settled.hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT);
  const settledRows = (
    <>
      {settledGroups.map((group) =>
        group.rows.length === 0 ? null : (
          <Fragment key={group.id}>
            <li
              data-settled-label=""
              className="flex h-6 list-none items-center px-2.5 text-2xs text-sidebar-muted-foreground"
            >
              {group.label}
            </li>
            {group.rows}
          </Fragment>
        ),
      )}
      {settled.hiddenCount > 0 ? (
        <li className="list-none">
          <button
            type="button"
            data-sidebar-row="settled:more"
            data-sidebar-parent="shelf:settled"
            aria-disabled={settled.loading}
            onClick={() => {
              if (!settled.loading) settled.onShowMore();
            }}
            className="flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default"
          >
            <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
            {settled.loading
              ? gt`Loading`
              : settled.failed
                ? gt`Could not load older threads. Retry`
                : gt`${plural({ count: pageCount }, { one: part`Show ${{ count: pageCount }} more`, other: part`Show ${{ count: pageCount }} more` })}`}
          </button>
        </li>
      ) : null}
    </>
  );

  const shelves = [
    { id: "working", label: gt`In progress`, count: inProgress.count, rows: inProgress.children },
    { id: "snoozed", label: gt`Snoozed`, count: snoozed.count, rows: snoozed.children },
    { id: "settled", label: gt`Settled`, count: settled.count, rows: settledRows },
  ]
    .filter((shelf) => shelf.count > 0)
    .map((shelf) => ({ ...shelf, open: openIds.includes(shelf.id) }));

  // The shelves may take half the container, so that half is what has to hold them.
  const neededRem = shelves.length === 0 ? 0 : shelves.length * HEADING_REM + TILE_REM + 0.25;
  const report = useStableCallback(onInlineChange);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the container's height is only known to the browser
  useLayoutEffect(() => {
    if (!container) return;
    return observeResize(container, (entries) => {
      const height = entries.at(-1)?.contentRect.height;
      // A collapsed or hidden sidebar measures zero, which says nothing about the window.
      if (!height) return;
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const next = height / 2 < neededRem * rem;
      setInline(next);
      report(next);
    });
  }, [container, neededRem, report]);

  if (shelves.length === 0) return null;
  return (
    <div
      className={cn("grid shrink-0 px-2 pt-1", !inline && "max-h-1/2")}
      // Grid shares a capped height evenly, so a long list cannot squeeze a short one to a sliver.
      style={{
        gridTemplateRows: shelves
          .map((shelf) => (shelf.open ? "minmax(0, auto) auto" : "auto"))
          .join(" "),
      }}
    >
      {shelves.map((shelf) => (
        <Fragment key={shelf.id}>
          {shelf.open ? (
            <ul
              id={`${idPrefix}${shelf.id}`}
              aria-label={shelf.label}
              className="min-h-0 overflow-y-auto"
            >
              {shelf.rows}
            </ul>
          ) : null}
          <CollapsibleSectionHeader
            data-sidebar-row={`shelf:${shelf.id}`}
            aria-controls={shelf.open ? `${idPrefix}${shelf.id}` : undefined}
            expanded={shelf.open}
            onClick={() =>
              setOpenIds((ids) =>
                ids.includes(shelf.id) ? ids.filter((id) => id !== shelf.id) : [...ids, shelf.id],
              )
            }
            accessory={<span className="font-normal tabular-nums">{shelf.count}</span>}
          >
            {shelf.label}
          </CollapsibleSectionHeader>
        </Fragment>
      ))}
    </div>
  );
}
