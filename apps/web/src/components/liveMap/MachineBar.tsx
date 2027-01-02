import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { CircleAlertIcon, CircleArrowUpIcon } from "lucide-react";

import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";

import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { MapHelperCount, MapSince, MapTitle } from "./ChatMapCard";
import {
  type MapMachine,
  mapMachinesAtom,
  mapTotalsAtom,
  pointedMachineAtom,
  pressedMachineAtom,
  severalMachinesAtom,
} from "./liveMapAtoms";
import { type MapFooterServer, mapFooterAtom } from "./liveMapState";

function useNoteWords() {
  const gt = useGT();
  return (note: MapFooterServer["note"]) => {
    switch (note) {
      case "offline":
        return gt`Offline`;
      case "reconnecting":
        return gt`Reconnecting`;
      case "loading":
        return gt`Loading`;
      case "needs-update":
        return gt`Update for all links`;
      case "coordinator-not-loaded":
        return gt`Coordinator not loaded`;
      case "chief-not-loaded":
        return gt`Chief not loaded`;
    }
  };
}

const noteIcon = (note: MapFooterServer["note"]) =>
  note === "needs-update" ? (
    <CircleArrowUpIcon aria-hidden className="size-3.5 shrink-0" />
  ) : note === "coordinator-not-loaded" || note === "chief-not-loaded" ? (
    <CircleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
  ) : null;

function MachineNote({ server }: { readonly server: MapFooterServer }) {
  const words = useNoteWords()(server.note);
  const icon = noteIcon(server.note);
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      {icon}
      {/* A phone keeps the icon, and the word where there is no icon to say it. */}
      <span className={icon === null ? undefined : "max-sm:sr-only"}>{words}</span>
      {server.since === null ? null : (
        <span className="max-sm:hidden">
          <MapSince atMs={server.since} />
        </span>
      )}
    </span>
  );
}

function Machine({ machine }: { readonly machine: MapMachine }) {
  const gt = useGT();
  const point = useAtomSet(pointedMachineAtom);
  const lost = machine.notes.some(({ note }) => note === "offline" || note === "reconnecting");
  const { chats, helpers } = machine;
  return (
    <ToggleGroupItem
      value={machine.id}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") point(machine.id);
      }}
    >
      <EnvironmentMachineIcon aria-hidden kind={machine.machine} />
      <MapTitle text={machine.label} className="max-w-36 text-xs max-sm:max-w-28" />
      <span className="flex gap-3 font-normal text-muted-foreground text-xs tabular-nums max-sm:gap-2">
        {machine.reported ? <span className="max-sm:hidden">{gt`Not connected`}</span> : null}
        {machine.notes.map((note) => (
          <MachineNote key={note.note} server={note} />
        ))}
        <span className={lost ? "max-sm:hidden" : undefined}>
          <span aria-hidden className="sm:hidden">
            {chats}
          </span>
          <span className="max-sm:sr-only">
            {chats === 1 ? gt`1 chat` : gt`${{ count: chats }} chats`}
          </span>
        </span>
        {helpers > 0 ? (
          <span className="max-sm:hidden">
            <MapHelperCount count={helpers} />
          </span>
        ) : null}
      </span>
    </ToggleGroupItem>
  );
}

function MachineBar() {
  const gt = useGT();
  const machines = useAtomValue(mapMachinesAtom);
  const [pressed, press] = useAtom(pressedMachineAtom);
  const point = useAtomSet(pointedMachineAtom);
  return (
    <ToggleGroup
      aria-label={gt`Machines`}
      value={pressed === null ? [] : [pressed]}
      onValueChange={(next) => press(next[0] ?? null)}
      onPointerLeave={() => point(null)}
    >
      {machines.map((machine) => (
        <Machine key={machine.id} machine={machine} />
      ))}
    </ToggleGroup>
  );
}

function Totals() {
  const gt = useGT();
  const { chats, helpers, done } = useAtomValue(mapTotalsAtom);
  const { snoozed, hiddenByTags, servers } = useAtomValue(mapFooterAtom);
  return (
    <span className="flex flex-wrap items-center gap-x-4 gap-y-1 py-1 tabular-nums">
      <span>{chats === 1 ? gt`1 chat` : gt`${{ count: chats }} chats`}</span>
      {helpers > 0 ? <MapHelperCount count={helpers} /> : null}
      {done > 0 ? <span>{gt`${{ count: done }} done`}</span> : null}
      {snoozed > 0 ? <span>{gt`${{ count: snoozed }} snoozed`}</span> : null}
      {hiddenByTags > 0 ? <span>{gt`${{ count: hiddenByTags }} hidden by tags`}</span> : null}
      {servers.map((server) => (
        <MachineNote key={`${server.environmentId}:${server.note}`} server={server} />
      ))}
    </span>
  );
}

export function MapFooterBar() {
  return useAtomValue(severalMachinesAtom) ? <MachineBar /> : <Totals />;
}
