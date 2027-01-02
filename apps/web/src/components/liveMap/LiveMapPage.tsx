import { useAtom, useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { SearchIcon, WaypointsIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { SidebarInset } from "~/components/ui/sidebar";
import { Skeleton } from "~/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";

import { MAP_CARDS } from "./cards";
import { MapCardsContext } from "./ChatMapCard";
import { HelperColumn, HelperList } from "./HelperNodes";
import { liveMapView, mapFilterAtom, needsYouCountAtom, serverMissingAtom } from "./liveMapAtoms";
import { mapFooterAtom } from "./liveMapState";
import { MapFooterBar } from "./MachineBar";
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

function MapBody() {
  const gt = useGT();
  const loading = useAtomValue(mapFooterAtom, (footer) => footer.loading);
  const filter = useAtomValue(mapFilterAtom);
  const empty = useAtomValue(liveMapView.filled, (filled) =>
    Object.values(filled).every((drawn) => !drawn),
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
          left={<HelperColumn column="talk" />}
          right={<HelperColumn column="coordinators" />}
          below={<HelperList />}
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
  const phone = useMediaQuery("max-sm");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The URL and the screen own this part of the filter, and the map's atoms read it.
  useLayoutEffect(() => {
    setFilter((current) => ({ ...current, needsYou, phone }));
  }, [needsYou, phone, setFilter]);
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
