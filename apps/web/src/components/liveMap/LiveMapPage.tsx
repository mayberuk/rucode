import { useAtom, useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { CircleAlertIcon, CircleArrowUpIcon, SearchIcon, WaypointsIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { SidebarInset } from "~/components/ui/sidebar";
import { Skeleton } from "~/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { buildThreadRouteParams } from "~/threadRoutes";

import { MAP_CARDS } from "./cards";
import { MapCardsContext, MapSince, MapTitle } from "./ChatMapCard";
import {
  liveMapView,
  mapFilterAtom,
  mapOpenChatCountAtom,
  needsYouCountAtom,
  serverMissingAtom,
} from "./liveMapAtoms";
import { type MapFooterServer, mapFooterAtom } from "./liveMapState";
import { MapCanvas } from "./MapCanvas";

function NeedsYouCount() {
  const count = useAtomValue(needsYouCountAtom);
  const missing = useAtomValue(serverMissingAtom);
  return (
    <span className="font-normal text-muted-foreground tabular-nums" data-map-count>
      {count}
      {missing ? "+" : null}
    </span>
  );
}

function ServerNote({ server }: { readonly server: MapFooterServer }) {
  const gt = useGT();
  const label = server.label;
  return (
    <span className="flex min-w-0 items-center gap-1">
      {server.note === "needs-update" ? (
        <CircleArrowUpIcon aria-hidden className="size-3.5 shrink-0" />
      ) : server.note === "coordinator-not-loaded" || server.note === "chief-not-loaded" ? (
        <CircleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
      ) : null}
      <span className="truncate">{label}</span>
      <span className="shrink-0 whitespace-nowrap">
        {server.note === "offline"
          ? gt`offline`
          : server.note === "reconnecting"
            ? gt`reconnecting`
            : server.note === "loading"
              ? gt`loading`
              : server.note === "needs-update"
                ? gt`Update for all links`
                : server.note === "coordinator-not-loaded"
                  ? gt`Coordinator not loaded`
                  : gt`Chief not loaded`}
      </span>
      {server.since !== null ? <MapSince atMs={server.since} /> : null}
    </span>
  );
}

function MapFooterBar() {
  const gt = useGT();
  const footer = useAtomValue(mapFooterAtom);
  const open = useAtomValue(mapOpenChatCountAtom);
  const finished = footer.finishedToday.length;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 py-1">
      <span className="tabular-nums">
        {open === 1 ? gt`1 chat` : gt`${{ count: open }} chats`}
      </span>
      {finished > 0 ? (
        <Popover>
          {/* Not a Button: every size is heavier or larger than the counts beside it. */}
          <PopoverTrigger
            render={
              <button
                type="button"
                className="relative cursor-pointer rounded-sm tabular-nums outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:text-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3.5"
              />
            }
          >
            {gt`${{ count: `${finished}${footer.finishedTodayMore ? "+" : ""}` }} finished today`}
          </PopoverTrigger>
          <PopoverPopup side="top" align="start" className="w-72">
            <ul className="max-h-72 overflow-y-auto">
              {footer.finishedToday.map((thread) => (
                <li key={scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))}>
                  <Link
                    to="/$environmentId/$threadId"
                    params={buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id))}
                    className="block rounded-md px-2 py-1.5 text-foreground text-sm hover:bg-accent"
                  >
                    <MapTitle text={thread.title} className="block" />
                  </Link>
                </li>
              ))}
            </ul>
          </PopoverPopup>
        </Popover>
      ) : null}
      {footer.snoozed > 0 ? (
        <span className="tabular-nums">{gt`${{ count: footer.snoozed }} snoozed`}</span>
      ) : null}
      {footer.hiddenByTags > 0 ? (
        <span className="tabular-nums">{gt`${{ count: footer.hiddenByTags }} hidden by tags`}</span>
      ) : null}
      {footer.servers.map((server) => (
        <ServerNote key={`${server.environmentId}:${server.note}`} server={server} />
      ))}
    </span>
  );
}

function MapBody() {
  const gt = useGT();
  const loading = useAtomValue(mapFooterAtom, (footer) => footer.loading);
  const filter = useAtomValue(mapFilterAtom);
  const empty = useAtomValue(liveMapView.columns, (columns) =>
    Object.values(columns).every((ids) => ids.length === 0),
  );
  if (loading) {
    return (
      <div data-map-skeleton className="flex flex-1 flex-col gap-3.5 p-6">
        <Skeleton className="h-16 w-full max-w-90" />
        <Skeleton className="h-16 w-full max-w-90" />
        <Skeleton className="h-16 w-full max-w-90" />
      </div>
    );
  }
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <MapCardsContext value={MAP_CARDS}>
        <MapCanvas
          view={liveMapView}
          cards={MAP_CARDS}
          titles={{ talk: gt`You talk here`, chief: gt`Chief`, coordinators: gt`Coordinators` }}
          footer={<MapFooterBar />}
        />
      </MapCardsContext>
      {empty ? (
        <p className="pointer-events-none absolute inset-0 grid place-items-center text-muted-foreground text-sm">
          {filter.query.trim() !== ""
            ? gt`No matches`
            : filter.needsYou
              ? gt`Nothing needs you`
              : gt`No open chats`}
        </p>
      ) : null}
    </div>
  );
}

export function LiveMapPage({
  needsYou,
  onNeedsYouChange,
}: {
  readonly needsYou: boolean;
  readonly onNeedsYouChange: (needsYou: boolean) => void;
}) {
  const gt = useGT();
  const [filter, setFilter] = useAtom(mapFilterAtom);
  const [searching, setSearching] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The URL owns this half of the filter, and the map's atoms read it.
  useLayoutEffect(() => {
    setFilter((current) => ({ ...current, needsYou }));
  }, [needsYou, setFilter]);
  const closeSearch = () => {
    setSearching(false);
    setFilter((current) => ({ ...current, query: "" }));
    searchButton.current?.focus();
  };
  return (
    <SidebarInset data-page="map" className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="border-border border-b bg-background">
        <WaypointsIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <h1 className={searching ? "sr-only" : "font-medium text-sm"}>{gt`Map`}</h1>
        <div className="ms-auto flex min-w-0 items-center gap-2 [-webkit-app-region:no-drag]">
          {searching ? (
            <Input
              autoFocus
              type="search"
              size="sm"
              aria-label={gt`Search`}
              value={filter.query}
              onChange={(event) => {
                const query = event.target.value;
                setFilter((current) => ({ ...current, query }));
              }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                if (filter.query === "") closeSearch();
                else setFilter((current) => ({ ...current, query: "" }));
              }}
            />
          ) : null}
          <ToggleGroup
            aria-label={gt`Show`}
            className="pointer-coarse:*:min-h-11 pointer-coarse:*:min-w-11"
            value={[needsYou ? "needs-you" : "all"]}
            onValueChange={(value) => {
              if (value[0] !== undefined) onNeedsYouChange(value[0] === "needs-you");
            }}
          >
            <ToggleGroupItem value="all">{gt`All`}</ToggleGroupItem>
            <ToggleGroupItem value="needs-you">
              {gt`Needs you`} <NeedsYouCount />
            </ToggleGroupItem>
          </ToggleGroup>
          <Button
            ref={searchButton}
            size="icon-sm"
            variant="ghost"
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            aria-label={gt`Search`}
            aria-pressed={searching}
            onClick={() => (searching ? closeSearch() : setSearching(true))}
          >
            <SearchIcon />
          </Button>
        </div>
      </WorkspacePageHeader>
      <SharedTooltipProvider>
        <MapBody />
      </SharedTooltipProvider>
    </SidebarInset>
  );
}
